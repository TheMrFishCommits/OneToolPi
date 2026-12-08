// OneToolPi core: run one shell command the way a one-tool harness needs it run.
// Plain Node (>= 20), no pi imports, so it can be tested without pi.

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_ASYNC_AFTER_MS = 120_000;
export const HEAD_LINES = 400;
export const TAIL_LINES = 400;
export const MAX_LINE_CHARS = 2_000;
export const MAX_RESULT_BYTES = 64 * 1024;
export const STATE_DIR_NAME = ".onetool";

const IS_WINDOWS = process.platform === "win32";
const WHOLE_FILE_LIMIT = 8 * 1024 * 1024; // logs up to this size are read whole
const EDGE_CHUNK = 1024 * 1024; // otherwise read this much from each end

// ---------------------------------------------------------------- shell ----

/** Find bash. Order: explicit path, ONETOOL_SHELL, Git Bash on Windows, system bash. */
export function resolveShell(explicit, env = process.env) {
	if (explicit) return explicit;
	if (env.ONETOOL_SHELL) return env.ONETOOL_SHELL;
	if (!IS_WINDOWS) return fs.existsSync("/bin/bash") ? "/bin/bash" : "bash";
	const candidates = [
		env.ProgramFiles && path.join(env.ProgramFiles, "Git", "bin", "bash.exe"),
		env["ProgramFiles(x86)"] && path.join(env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
		env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
	].filter(Boolean);
	for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
	return "bash.exe";
}

/** Return a copy of env with dir first on PATH (Windows names the variable "Path"). */
export function prependPath(env, dir) {
	const out = { ...env };
	const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	out[key] = out[key] ? `${dir}${path.delimiter}${out[key]}` : dir;
	return out;
}

/** True when `command` exits 0 in the shell within the time limit. */
export function shellSucceeds(shell, command, env = process.env, timeoutMs = 8_000) {
	return new Promise((resolve) => {
		execFile(shell, ["-c", command], { env, timeout: timeoutMs, windowsHide: true }, (error) => resolve(!error));
	});
}

// ---------------------------------------------------------------- state ----

export function stateDirFor(cwd, env = process.env) {
	return env.ONETOOL_STATE_DIR ? path.resolve(env.ONETOOL_STATE_DIR) : path.join(cwd, STATE_DIR_NAME);
}

/** Path as the model should see it: relative to cwd when inside it, forward slashes. */
export function displayPath(file, cwd) {
	const relative = path.relative(cwd, file);
	const inside = relative && !relative.startsWith("..") && !path.isAbsolute(relative);
	return (inside ? relative : file).split(path.sep).join("/");
}

/**
 * Keep the state directory out of `git status` by adding it to .git/info/exclude
 * (local to the clone, never committed). Returns true when an exclude entry is in place.
 */
export function ensureGitExcluded(cwd, entry = `${STATE_DIR_NAME}/`) {
	let dir = path.resolve(cwd);
	for (;;) {
		const dotGit = path.join(dir, ".git");
		if (fs.existsSync(dotGit)) {
			try {
				let gitDir = dotGit;
				if (fs.statSync(dotGit).isFile()) {
					// Worktree or submodule: ".git" is a file "gitdir: <path>".
					const match = fs.readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+?)\s*$/m);
					if (!match) return false;
					gitDir = path.resolve(dir, match[1]);
					const commonDir = path.join(gitDir, "commondir");
					if (fs.existsSync(commonDir)) gitDir = path.resolve(gitDir, fs.readFileSync(commonDir, "utf8").trim());
				}
				const infoDir = path.join(gitDir, "info");
				fs.mkdirSync(infoDir, { recursive: true });
				const excludeFile = path.join(infoDir, "exclude");
				const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
				if (!current.split(/\r?\n/).includes(entry)) {
					const separator = current === "" || current.endsWith("\n") ? "" : "\n";
					fs.appendFileSync(excludeFile, `${separator}${entry}\n`);
				}
				return true;
			} catch {
				return false;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

/** Delete task logs older than maxAgeMs. Best effort. */
export function pruneOldLogs(tasksDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
	try {
		const cutoff = Date.now() - maxAgeMs;
		for (const name of fs.readdirSync(tasksDir)) {
			if (!/^bash-[0-9a-f]+\.log$/.test(name)) continue;
			const file = path.join(tasksDir, name);
			if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
		}
	} catch {
		// nothing to prune
	}
}

// --------------------------------------------------------------- output ----

function capLine(line) {
	if (line.length <= MAX_LINE_CHARS) return line;
	return `${line.slice(0, MAX_LINE_CHARS)} … [+${line.length - MAX_LINE_CHARS} chars]`;
}

function splitLines(text) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.length && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/**
 * Keep the first HEAD_LINES and last TAIL_LINES lines of `text`.
 * `marker(omittedLines)` supplies the line that replaces the middle.
 */
export function shapeText(
	text,
	marker = (lines, bytes) =>
		lines != null ? `[… ${lines.toLocaleString("en-US")} lines omitted]` : `[… about ${Math.round((bytes ?? 0) / 1024)} KB omitted]`,
) {
	const lines = splitLines(text);
	let truncated = false;
	let shaped;
	if (lines.length <= HEAD_LINES + TAIL_LINES) {
		shaped = lines.map(capLine);
	} else {
		truncated = true;
		const omitted = lines.length - HEAD_LINES - TAIL_LINES;
		shaped = [...lines.slice(0, HEAD_LINES).map(capLine), marker(omitted), ...lines.slice(-TAIL_LINES).map(capLine)];
	}
	let out = shaped.join("\n");
	if (Buffer.byteLength(out, "utf8") > MAX_RESULT_BYTES) {
		// Still too big (very long lines): keep both ends by bytes.
		truncated = true;
		const half = Math.floor(MAX_RESULT_BYTES / 2);
		const buffer = Buffer.from(out, "utf8");
		const cut = buffer.length - 2 * half;
		out = `${buffer.subarray(0, half).toString("utf8")}\n${marker(null, cut)}\n${buffer.subarray(buffer.length - half).toString("utf8")}`;
	}
	return { text: out, truncated, totalLines: lines.length };
}

/** Read a log file and shape it. Very large logs are read from both ends only. */
export function readShaped(logPath, markerFor) {
	let size = 0;
	try {
		size = fs.statSync(logPath).size;
	} catch {
		return { text: "", truncated: false, totalLines: 0, bytes: 0 };
	}
	if (size <= WHOLE_FILE_LIMIT) {
		const shaped = shapeText(fs.readFileSync(logPath, "utf8"), markerFor);
		return { ...shaped, bytes: size };
	}
	const fd = fs.openSync(logPath, "r");
	try {
		const head = Buffer.alloc(EDGE_CHUNK);
		const tail = Buffer.alloc(EDGE_CHUNK);
		fs.readSync(fd, head, 0, EDGE_CHUNK, 0);
		fs.readSync(fd, tail, 0, EDGE_CHUNK, size - EDGE_CHUNK);
		const headLines = splitLines(head.toString("utf8")).slice(0, HEAD_LINES).map(capLine);
		const tailLines = splitLines(tail.toString("utf8")).slice(-TAIL_LINES).map(capLine);
		const text = [...headLines, markerFor(null, size), ...tailLines].join("\n");
		return { text, truncated: true, totalLines: null, bytes: size };
	} finally {
		fs.closeSync(fd);
	}
}

/** Last part of a log, for live progress display. */
export function readTail(logPath, maxBytes = 16 * 1024) {
	try {
		const size = fs.statSync(logPath).size;
		const length = Math.min(size, maxBytes);
		const buffer = Buffer.alloc(length);
		const fd = fs.openSync(logPath, "r");
		try {
			fs.readSync(fd, buffer, 0, length, size - length);
		} finally {
			fs.closeSync(fd);
		}
		return buffer.toString("utf8");
	} catch {
		return "";
	}
}

// ------------------------------------------------------------ processes ----

/** Kill a process and everything it started. */
export function killTree(pid) {
	return new Promise((resolve) => {
		if (!pid) return resolve(false);
		if (IS_WINDOWS) {
			execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve(true));
			return;
		}
		const signalGroup = (signal) => {
			try {
				process.kill(-pid, signal); // the command runs in its own process group
				return true;
			} catch {
				try {
					process.kill(pid, signal);
					return true;
				} catch {
					return false;
				}
			}
		};
		signalGroup("SIGTERM");
		setTimeout(() => {
			signalGroup("SIGKILL");
			resolve(true);
		}, 1_000);
	});
}

/** The command the model can run from bash to stop a backgrounded process. */
export function stopCommandFor(pid) {
	return IS_WINDOWS ? `taskkill //PID ${pid} //T //F` : `kill -- -${pid}`;
}

function seconds(ms) {
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Background processes started in this pi process, keyed by task id. */
export class Registry {
	constructor() {
		this.tasks = new Map();
	}
	add(task) {
		this.tasks.set(task.id, task);
	}
	running() {
		return [...this.tasks.values()].filter((task) => task.state === "running");
	}
	get(id) {
		return this.tasks.get(id);
	}
	async killAll() {
		await Promise.all(this.running().map((task) => killTree(task.pid)));
	}
}

/**
 * Run `command` in a fresh bash process.
 *
 * Resolves when the command exits, when it has run for asyncAfterMs (it then keeps
 * running in the background and its output keeps going to the log file), or when
 * `signal` aborts (the process tree is killed).
 *
 * @returns {Promise<{state: "exited"|"backgrounded"|"aborted"|"failed", text: string,
 *   output: string, exitCode: number|null, termSignal: string|null, wallMs: number,
 *   truncated: boolean, pid: number|undefined, logPath: string, logKept: boolean, id: string}>}
 */
export async function runBash({
	command,
	description = "",
	asyncAfterMs = DEFAULT_ASYNC_AFTER_MS,
	cwd,
	env = process.env,
	shell,
	stateDir,
	signal,
	onProgress,
	registry,
}) {
	const id = crypto.randomBytes(2).toString("hex");
	const tasksDir = path.join(stateDir ?? stateDirFor(cwd, env), "tasks");
	fs.mkdirSync(tasksDir, { recursive: true });
	const logPath = path.join(tasksDir, `bash-${id}.log`);
	const shownLog = displayPath(logPath, cwd);
	const started = Date.now();

	const marker = (omittedLines, omittedBytes) => {
		const what =
			omittedLines != null
				? `${omittedLines.toLocaleString("en-US")} lines omitted`
				: `about ${Math.round((omittedBytes ?? 0) / 1024).toLocaleString("en-US")} KB omitted`;
		return `[… ${what} · full output: ${shownLog} · read a slice with sed -n 'A,Bp' or search it with grep]`;
	};

	// stdin is closed, stdout and stderr go straight to the log file. The file, not a
	// pipe, is the source of truth, so output keeps flowing after this call returns.
	const logFd = fs.openSync(logPath, "w");
	let child;
	try {
		child = spawn(resolveShell(shell, env), ["-c", command], {
			cwd,
			env,
			stdio: ["ignore", logFd, logFd],
			detached: !IS_WINDOWS, // own process group, so the whole tree can be signalled
			windowsHide: true,
		});
	} finally {
		fs.closeSync(logFd);
	}

	const task = { id, pid: child.pid, command, description, logPath, started, state: "running", exitCode: null };
	const exited = new Promise((resolve) => {
		child.once("error", (error) => resolve({ error }));
		child.once("exit", (code, termSignal) => resolve({ code, termSignal }));
	});
	exited.then((end) => {
		task.state = "exited";
		task.exitCode = end.code ?? null;
		task.ended = Date.now();
	});

	let timer;
	const timedOut = new Promise((resolve) => {
		timer = setTimeout(() => resolve("background"), Math.max(0, asyncAfterMs));
	});
	const aborted = new Promise((resolve) => {
		if (!signal) return;
		if (signal.aborted) resolve("aborted");
		else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
	});
	const progress = onProgress ? setInterval(() => onProgress(readTail(logPath)), 400) : null;

	const outcome = await Promise.race([exited.then(() => "exited"), timedOut, aborted]);
	clearTimeout(timer);
	if (progress) clearInterval(progress);

	const base = { id, pid: child.pid, logPath };

	if (outcome === "aborted") {
		await killTree(child.pid);
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		const shaped = readShaped(logPath, marker);
		const wallMs = Date.now() - started;
		const footer = `[aborted by the user after ${seconds(wallMs)}]`;
		if (!shaped.truncated) fs.rmSync(logPath, { force: true });
		return {
			...base,
			state: "aborted",
			output: shaped.text,
			text: joinOutput(shaped.text, footer),
			exitCode: null,
			termSignal: null,
			wallMs,
			truncated: shaped.truncated,
			logKept: shaped.truncated,
		};
	}

	if (outcome === "background") {
		registry?.add(task);
		// When it finishes later, say so at the end of the log the model is tailing.
		exited.then((end) => {
			const line = end.error
				? `[failed: ${end.error.message}]`
				: end.termSignal
					? `[killed by ${end.termSignal} · ${seconds(Date.now() - started)}]`
					: `[exit ${end.code} · ${seconds(Date.now() - started)}]`;
			try {
				fs.appendFileSync(logPath, `\n${line}\n`);
			} catch {
				// log directory was removed; nothing to report to
			}
		});
		const shaped = readShaped(logPath, marker);
		const wallMs = Date.now() - started;
		const footer = `[still running after ${seconds(wallMs)} · backgrounded · pid ${child.pid} · log: ${shownLog} · stop: ${stopCommandFor(child.pid)}]`;
		return {
			...base,
			state: "backgrounded",
			output: shaped.text,
			text: joinOutput(shaped.text, footer),
			exitCode: null,
			termSignal: null,
			wallMs,
			truncated: shaped.truncated,
			logKept: true,
		};
	}

	const end = await exited;
	const wallMs = Date.now() - started;
	if (end.error) {
		fs.rmSync(logPath, { force: true });
		const message = `[could not start bash: ${end.error.message}]`;
		return {
			...base,
			state: "failed",
			output: "",
			text: message,
			exitCode: null,
			termSignal: null,
			wallMs,
			truncated: false,
			logKept: false,
		};
	}
	const shaped = readShaped(logPath, marker);
	if (!shaped.truncated) fs.rmSync(logPath, { force: true });
	const footer = end.termSignal ? `[killed by ${end.termSignal} · ${seconds(wallMs)}]` : `[exit ${end.code} · ${seconds(wallMs)}]`;
	return {
		...base,
		state: "exited",
		output: shaped.text,
		text: joinOutput(shaped.text, footer),
		exitCode: end.code ?? null,
		termSignal: end.termSignal ?? null,
		wallMs,
		truncated: shaped.truncated,
		logKept: shaped.truncated,
	};
}

function joinOutput(output, footer) {
	return output ? `${output}\n${footer}` : footer;
}

// ---------------------------------------------------------------- guard ----

/**
 * Commands that are destructive beyond the workspace or hard to undo.
 * This is a seatbelt, not a sandbox: shell text cannot be analysed reliably.
 */
export const GUARD_PATTERNS = [
	{ re: /\brm\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:-[a-zA-Z-]+\s+)*(?:\/|\/\*|~|~\/|\$HOME|"\$HOME"|\.\.|\.\.\/)(?:\s|$|;|&)/, why: "recursive delete of the root, home or parent directory" },
	{ re: /\bgit\s+push\b[^\n;|&]*\s(?:--force(?!-with-lease)\b|-f\b)/, why: "force push" },
	{ re: /\b(?:mkfs(?:\.\w+)?|diskpart|fdisk|parted)\b/, why: "disk partitioning or formatting" },
	{ re: /\bdd\b[^\n;|&]*\bof=\/dev\//, why: "raw write to a device" },
	{ re: /\bformat\s+[a-zA-Z]:/, why: "formatting a drive" },
	{ re: /\b(?:shutdown|reboot|poweroff|halt)\b(?:\s|$)/, why: "shutting down the machine" },
	{ re: /\b(?:curl|wget)\b[^\n;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, why: "piping a download into a shell" },
	{ re: /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n;&]*\|\s*(?:iex|Invoke-Expression)\b/i, why: "piping a download into PowerShell" },
	{ re: /\breg(?:\.exe)?\s+delete\b/i, why: "deleting registry keys" },
	{ re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, why: "fork bomb" },
	{ re: /\bchmod\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*R[a-zA-Z]*\s+\d+\s+\/(?:\s|$)/, why: "recursive permission change on /" },
];

/** Returns the reason a command is flagged, or null. */
export function guardReason(command) {
	for (const { re, why } of GUARD_PATTERNS) if (re.test(command)) return why;
	return null;
}
