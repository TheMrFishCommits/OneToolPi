/**
 * OneToolPi: a one-tool harness for pi.
 *
 * Replaces pi's built-in `bash` tool with one that moves long-running commands to the
 * background, keeps the head and tail of long output, and reports exit status and
 * duration. Adds `view_media` for the one thing a shell cannot deliver: pixels.
 *
 * Load with `pi -e <this file> --tools bash,view_media`, or run `node scripts/onetool.mjs apply`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createReadTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
	DEFAULT_ASYNC_AFTER_MS,
	Registry,
	displayPath,
	ensureGitExcluded,
	guardReason,
	killTree,
	prependPath,
	pruneOldLogs,
	resolveShell,
	runBash,
	shellSucceeds,
	stateDirFor,
} from "./core.mjs";

const HERE = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const SHIMS_DIR = path.join(HERE, "..", "shims");
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

const BASH_DESCRIPTION =
	"Run a shell command in the workspace. Each call is a fresh bash process starting in the working directory; " +
	"only files persist between calls. A command still running after async_after_ms moves to the background and keeps running: " +
	"the call returns its pid, log path and stop command, so follow it with tail. " +
	"Output is cut to the first 400 and last 400 lines; the full output is saved to a file whose path is returned.";

const MEDIA_DESCRIPTION = "Look at an image file (PNG, JPEG, GIF, WebP). bash output is text only, so use this to see pixels.";

const bashParameters = Type.Object({
	command: Type.String({ description: "The command to run" }),
	description: Type.String({ description: "Short summary shown to the user" }),
	async_after_ms: Type.Optional(Type.Integer({ description: "Default 120000" })),
});

const bashOutput = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, head and tail only when long" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "File holding the complete output, when truncated" })),
	exit_code: Type.Optional(Type.Number({ description: "Absent while the command is still running" })),
	wall_time_seconds: Type.Number(),
	backgrounded: Type.Boolean(),
	pid: Type.Optional(Type.Number()),
	log_path: Type.Optional(Type.String({ description: "Live log of a backgrounded command" })),
});

function intFromEnv(name: string, fallback: number): number {
	const value = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(value) ? value : fallback;
}

export default function (pi: ExtensionAPI) {
	const registry = new Registry();
	const depth = intFromEnv("ONETOOL_DEPTH", 0);
	const maxDepth = intFromEnv("ONETOOL_MAX_DEPTH", 2);
	const excludedDirs = new Set<string>();
	let mediaHiddenByUs = false;
	let shimDecision: Promise<boolean> | undefined;

	const configuredShell = (): string => {
		let fromSettings: string | undefined;
		try {
			fromSettings = (pi as any).getSettings?.()?.shellPath;
		} catch {
			fromSettings = undefined;
		}
		return resolveShell(fromSettings);
	};

	// Git Bash on Windows often has `python` but a `python3` that is a store stub.
	// When that is the case, put a small forwarding shim first on PATH for commands.
	const needsPythonShim = (shell: string): Promise<boolean> => {
		if (process.platform !== "win32" || !fs.existsSync(path.join(SHIMS_DIR, "python3"))) return Promise.resolve(false);
		shimDecision ??= (async () => {
			if (await shellSucceeds(shell, "python3 --version")) return false;
			return shellSucceeds(shell, "python --version");
		})();
		return shimDecision;
	};

	const commandEnv = async (ctx: any, shell: string, stateDir: string): Promise<NodeJS.ProcessEnv> => {
		let env: NodeJS.ProcessEnv = { ...process.env };
		if (await needsPythonShim(shell)) env = prependPath(env, SHIMS_DIR);

		// What pi's own bash tool exposes to commands.
		const sessionFile: string | undefined = ctx.sessionManager?.getSessionFile?.() ?? undefined;
		const sessionId: string | undefined = ctx.sessionManager?.getSessionId?.() ?? undefined;
		env.PI_CODING_AGENT = "true";
		if (sessionId) env.PI_SESSION_ID = sessionId;
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		else delete env.PI_SESSION_FILE;
		if (ctx.model?.provider) env.PI_PROVIDER = ctx.model.provider;
		if (ctx.model?.id) env.PI_MODEL = ctx.model.id;
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = String(ctx.thinkingLevel);

		// For agents this agent starts through bash (`pi -p "<task>"`).
		env.ONETOOL_DEPTH = String(depth + 1);
		env.ONETOOL_ROOT_STATE = process.env.ONETOOL_ROOT_STATE ?? stateDir;
		if (sessionFile) env.ONETOOL_PARENT_SESSION = sessionFile;
		return env;
	};

	const modelSeesImages = (model: any): boolean => !model || !Array.isArray(model.input) || model.input.includes("image");

	// Do not spend prompt tokens declaring an image viewer to a model that cannot take images.
	const syncMediaTool = (model: any) => {
		const active: string[] = pi.getActiveTools();
		if (!modelSeesImages(model)) {
			if (active.includes("view_media")) {
				pi.setActiveTools(active.filter((name) => name !== "view_media"));
				mediaHiddenByUs = true;
			}
		} else if (mediaHiddenByUs && !active.includes("view_media")) {
			pi.setActiveTools([...active, "view_media"]);
			mediaHiddenByUs = false;
		}
	};

	// ------------------------------------------------------------- bash ----

	pi.registerTool({
		name: "bash",
		label: "bash",
		description: BASH_DESCRIPTION,
		promptSnippet: "Run shell commands; long-running ones continue in the background",
		parameters: bashParameters,
		outputSchema: bashOutput,

		// `description` is for the UI. A model that leaves it out should not lose a turn to a schema error.
		prepareArguments(args: any) {
			if (args && typeof args.command === "string" && typeof args.description !== "string") {
				return { ...args, description: "" };
			}
			return args;
		},

		async execute(_toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
			const cwd: string = ctx.cwd;
			const stateDir = stateDirFor(cwd);
			if (!excludedDirs.has(cwd)) {
				excludedDirs.add(cwd);
				if (!process.env.ONETOOL_STATE_DIR) ensureGitExcluded(cwd);
			}
			const shell = configuredShell();
			const result = await runBash({
				command: params.command,
				description: params.description,
				asyncAfterMs: params.async_after_ms ?? DEFAULT_ASYNC_AFTER_MS,
				cwd,
				env: await commandEnv(ctx, shell, stateDir),
				shell,
				stateDir,
				signal,
				registry,
				onProgress: onUpdate ? (text: string) => onUpdate({ content: [{ type: "text", text }], details: undefined }) : undefined,
			});

			const backgrounded = result.state === "backgrounded";
			const shownLog = displayPath(result.logPath, cwd);
			return {
				content: [{ type: "text", text: result.text }],
				details: result.logKept ? { fullOutputPath: result.logPath } : undefined,
				structuredContent: {
					output: result.output,
					truncated: result.truncated,
					...(result.logKept && !backgrounded ? { full_output_path: shownLog } : {}),
					...(result.exitCode != null ? { exit_code: result.exitCode } : {}),
					wall_time_seconds: Math.round(result.wallMs) / 1000,
					backgrounded,
					...(backgrounded ? { pid: result.pid, log_path: shownLog } : {}),
				},
				isError: result.state === "failed" || result.state === "aborted" || (result.state === "exited" && result.exitCode !== 0),
			};
		},

		renderCall(args: any, theme: any, context: any) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const summary = typeof args?.description === "string" && args.description ? `${theme.fg("toolTitle", theme.bold(args.description))}\n` : "";
			const command = typeof args?.command === "string" ? args.command : "";
			text.setText(`${summary}${theme.fg("muted", "$ ")}${command}`);
			return text;
		},
	} as any);

	// ------------------------------------------------------- view_media ----

	pi.registerTool({
		name: "view_media",
		label: "view_media",
		description: MEDIA_DESCRIPTION,
		promptSnippet: "Look at an image file",
		// pi activates extension tools by default whatever `defaultTools` says. Registering this one
		// inactive means it is declared only when named in `defaultTools` or `--tools`.
		defaultActive: false,
		parameters: Type.Object({ path: Type.String({ description: "Path to the image" }) }),

		async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
			const target = String(params.path ?? "").replace(/^@/, "");
			const extension = path.extname(target).toLowerCase();
			if (!IMAGE_EXTENSIONS.has(extension)) {
				throw new Error(`view_media opens images only (${[...IMAGE_EXTENSIONS].join(", ")}). Use bash for ${extension || "this file"}.`);
			}
			if (!modelSeesImages(ctx.model)) {
				throw new Error("The current model does not accept image input, so it cannot view this file.");
			}
			// pi's read tool already loads, resizes and encodes images.
			return createReadTool(ctx.cwd).execute(toolCallId, { path: target }, signal, onUpdate);
		},
	} as any);

	// ------------------------------------------------------------ guard ----

	pi.on("tool_call", async (event: any, ctx: any) => {
		if (event.toolName !== "bash" || process.env.ONETOOL_GUARD === "off") return undefined;
		const command = String(event.input?.command ?? "");
		const reason = guardReason(command);
		if (!reason) return undefined;
		if (!ctx.hasUI) {
			return { block: true, reason: `Blocked by the OneToolPi guard (${reason}). Set ONETOOL_GUARD=off to disable it.` };
		}
		const choice = await ctx.ui.select(`This command looks destructive (${reason}):\n\n  ${command}\n\nRun it?`, ["No", "Yes"]);
		return choice === "Yes" ? undefined : { block: true, reason: "Blocked by the user." };
	});

	// ---------------------------------------------------------- session ----

	pi.on("session_start", async (_event: any, ctx: any) => {
		if (depth > maxDepth) {
			process.stderr.write(`OneToolPi: agent nesting depth ${depth} exceeds ONETOOL_MAX_DEPTH=${maxDepth}; not starting.\n`);
			process.exit(3);
		}
		syncMediaTool(ctx.model);
		pruneOldLogs(path.join(stateDirFor(ctx.cwd), "tasks"));

		// Record parent → child links so token totals of delegated agents can be rolled up.
		const parent = process.env.ONETOOL_PARENT_SESSION;
		const rootState = process.env.ONETOOL_ROOT_STATE;
		const self: string | undefined = ctx.sessionManager?.getSessionFile?.() ?? undefined;
		if (parent && rootState && self) {
			try {
				fs.mkdirSync(rootState, { recursive: true });
				fs.appendFileSync(path.join(rootState, "children.jsonl"), `${JSON.stringify({ parent, child: self, at: new Date().toISOString() })}\n`);
			} catch {
				// accounting only; never block a session on it
			}
		}
	});

	pi.on("model_select", async (event: any) => {
		syncMediaTool(event.model);
	});

	pi.on("session_shutdown", async () => {
		if (process.env.ONETOOL_KEEP_BG !== "1") await registry.killAll();
	});

	// A command for the person at the keyboard. Not a model tool, so it costs no prompt tokens.
	pi.registerCommand("bg", {
		description: "List background commands, or stop one: /bg kill <id|all>",
		handler: async (args: string, ctx: any) => {
			const [verb, target] = String(args ?? "").trim().split(/\s+/);
			if (verb === "kill" && target) {
				const tasks = target === "all" ? registry.running() : [registry.get(target)].filter(Boolean);
				await Promise.all(tasks.map((task: any) => killTree(task.pid)));
				ctx.ui.notify(tasks.length ? `Stopped ${tasks.length} background command(s).` : `No running background command "${target}".`, "info");
				return;
			}
			const running = registry.running();
			if (running.length === 0) {
				ctx.ui.notify("No background commands are running.", "info");
				return;
			}
			const lines = running.map((task: any) => {
				const age = Math.round((Date.now() - task.started) / 1000);
				return `${task.id}  pid ${task.pid}  ${age}s  ${displayPath(task.logPath, ctx.cwd)}  ${task.description || task.command.split("\n")[0].slice(0, 60)}`;
			});
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
