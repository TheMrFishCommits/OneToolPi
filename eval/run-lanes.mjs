#!/usr/bin/env node
// Run one task through several pi configurations ("lanes") and compare the cost.
//
//   node eval/run-lanes.mjs --model <provider/id> [--model ...] [--lanes default,bash,onetool]
//        [--repeats 3] [--thinking medium] [--fixture <name in eval/fixtures>] [--timeout 900]
//        [--out <dir>] [--agent-dir <dir>] [--keep-work]
//   node eval/run-lanes.mjs --self-test        # check every fixture and verifier, no model calls
//
// Lanes:
//   default  stock pi: read, bash, edit, write and pi's own system prompt
//   bash     stock pi with only its built-in bash tool
//   onetool  OneToolPi: its bash, view_media and the short prompt
//   onetool-nomedia  OneToolPi without view_media (not in the default set)
//   onetool+<name>[+<name>...]  OneToolPi with extra prompt lines from eval/prompt-variants.json,
//                    to test whether a line earns its place (for example onetool+peek)
//
// Every lane runs in its own pi agent directory, so your normal pi configuration is neither
// used nor changed. Credentials and model definitions are linked (or copied, then removed)
// from your agent directory. Each run gets a fresh copy of the fixture repository.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { killTree } from "../extension/core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WINDOWS = process.platform === "win32";
const LANES = ["default", "bash", "onetool", "onetool-nomedia"];
const DEFAULT_LANES = ["default", "bash", "onetool"];
const CREDENTIAL_FILES = ["auth.json", "models.json", "models-store.json"];
const TOOLS = ["pytest", "ruff", "pyright"];

function parseArgs(argv) {
	const options = { models: [], lanes: undefined, repeats: 3, thinking: "medium", fixture: "billing-rename", timeout: 900, keepWork: false, selfTest: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => argv[++i] ?? fail(`${arg} needs a value`);
		if (arg === "--model") options.models.push(next());
		else if (arg === "--lanes") options.lanes = next().split(",").map((lane) => lane.trim()).filter(Boolean);
		else if (arg === "--repeats") options.repeats = Number.parseInt(next(), 10);
		else if (arg === "--thinking") options.thinking = next();
		else if (arg === "--fixture") {
			options.fixture = next();
			options.fixtureGiven = true;
		}
		else if (arg === "--timeout") options.timeout = Number.parseInt(next(), 10);
		else if (arg === "--out") options.out = next();
		else if (arg === "--agent-dir") options.agentDir = next();
		else if (arg === "--keep-work") options.keepWork = true;
		else if (arg === "--self-test") options.selfTest = true;
		else fail(`Unknown option: ${arg}`);
	}
	for (const lane of options.lanes ?? []) checkLane(lane);
	if (!options.selfTest && options.models.length === 0) fail("Give at least one --model <provider/id> (see `pi --list-models`).");
	if (!(options.repeats > 0)) fail("--repeats must be a positive number");
	return options;
}

/** Extra prompt lines to try out, by name. `onetool+peek` is the onetool lane with the "peek" line added. */
function promptVariants() {
	const file = path.join(ROOT, "eval", "prompt-variants.json");
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

function splitLane(lane) {
	const [base, ...variants] = lane.split("+");
	return { base, variants };
}

function checkLane(lane) {
	const { base, variants } = splitLane(lane);
	if (!LANES.includes(base)) fail(`Unknown lane "${lane}". Lanes: ${LANES.join(", ")}`);
	if (variants.length === 0) return;
	if (!base.startsWith("onetool")) fail(`Only the onetool lanes take prompt variants ("${lane}").`);
	const known = promptVariants();
	for (const variant of variants) if (!(variant in known)) fail(`Unknown prompt variant "${variant}" in "${lane}". Variants: ${Object.keys(known).join(", ") || "(none defined)"}`);
}

function fail(message) {
	console.error(message);
	console.error("See the header of eval/run-lanes.mjs for usage.");
	process.exit(2);
}

// ----------------------------------------------------------- environment ----

function onPath(name, env = process.env) {
	const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	const extensions = IS_WINDOWS ? ["", ".exe", ".cmd", ".bat"] : [""];
	for (const dir of (env[key] ?? "").split(path.delimiter)) {
		for (const extension of extensions) {
			const candidate = path.join(dir, name + extension);
			if (dir && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
		}
	}
	return undefined;
}

/** pi is a Node script. Run it with node directly, so no shell has to quote the prompt. */
function findPiScript() {
	if (process.env.PI_CLI_JS) return process.env.PI_CLI_JS;
	const launcher = onPath("pi");
	if (!launcher) fail("pi is not on PATH.");
	const real = fs.realpathSync(launcher);
	if (real.endsWith(".js")) return real;
	const beside = path.join(path.dirname(launcher), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	if (fs.existsSync(beside)) return beside;
	fail(`Found ${launcher} but not pi's cli.js. Set PI_CLI_JS to its path.`);
}

function withPath(env, ...dirs) {
	const out = { ...env };
	const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	out[key] = [...dirs, out[key]].filter(Boolean).join(path.delimiter);
	return out;
}

/** A virtualenv holding the fixture's toolchain, shared by every lane so they are on equal footing. */
function ensureToolchain() {
	const venv = path.join(ROOT, "eval", ".venv");
	const bin = path.join(venv, IS_WINDOWS ? "Scripts" : "bin");
	const python = path.join(bin, IS_WINDOWS ? "python.exe" : "python");
	const have = () => TOOLS.every((tool) => fs.existsSync(path.join(bin, tool + (IS_WINDOWS ? ".exe" : ""))));
	if (!have()) {
		console.log("Setting up the fixture toolchain (pytest, ruff, pyright) in eval/.venv ...");
		const base = ["python3", "python"].map((name) => onPath(name)).find((candidate) => {
			if (!candidate) return false;
			try {
				execFileSync(candidate, ["-c", "import venv, ensurepip"], { stdio: "ignore" });
				return true;
			} catch {
				return false;
			}
		});
		if (!base) fail("Need a Python 3 with venv support (on Debian or Ubuntu: sudo apt install python3-venv).");
		execFileSync(base, ["-m", "venv", venv], { stdio: "inherit" });
		execFileSync(python, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", ...TOOLS], { stdio: "inherit" });
	}
	// On Windows many agents type `python3`, which is often a store stub. Give every lane the same shim.
	const env = withPath(process.env, ...(IS_WINDOWS ? [path.join(ROOT, "shims")] : []), bin);
	execFileSync(path.join(bin, IS_WINDOWS ? "pyright.exe" : "pyright"), ["--version"], { env, stdio: "ignore" }); // first run downloads pyright itself
	return { python, env };
}

// ----------------------------------------------------------------- lanes ----

function prepareAgentDir(lane, dir, baseAgentDir) {
	fs.mkdirSync(dir, { recursive: true });
	const placed = [];
	for (const name of CREDENTIAL_FILES) {
		const source = path.join(baseAgentDir, name);
		const target = path.join(dir, name);
		if (!fs.existsSync(source) || fs.existsSync(target)) continue;
		try {
			fs.symlinkSync(fs.realpathSync(source), target, "file");
		} catch {
			fs.copyFileSync(source, target); // no symlink privilege (common on Windows)
		}
		placed.push(target);
	}
	const { base, variants } = splitLane(lane);
	if (base === "bash") {
		fs.writeFileSync(path.join(dir, "settings.json"), `${JSON.stringify({ defaultTools: ["bash"] }, null, 2)}\n`);
	} else if (base === "onetool" || base === "onetool-nomedia") {
		const flags = base === "onetool-nomedia" ? ["--no-media"] : [];
		execFileSync(process.execPath, [path.join(ROOT, "scripts", "onetool.mjs"), "apply", "--agent-dir", dir, ...flags], { stdio: "ignore" });
		if (variants.length) {
			// The extra lines go just above the prompt's last line, where a line added for good would go.
			const promptFile = path.join(dir, "SYSTEM.md");
			const lines = fs.readFileSync(promptFile, "utf8").trimEnd().split("\n");
			const known = promptVariants();
			lines.splice(-1, 0, ...variants.map((variant) => known[variant]));
			fs.writeFileSync(promptFile, `${lines.join("\n")}\n`);
		}
	}
	return placed;
}

/** Optional per-fixture settings: a data-generating setup script, a port variable, seed checks. */
function fixtureConfig(fixtureDir) {
	const file = path.join(fixtureDir, "fixture.json");
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

/**
 * Stop whatever the agent left listening on the run's port, such as a server it started.
 * On Windows a process that outlives pi cannot be reached through its parent, and it keeps
 * the working directory locked. Elsewhere the run's process group is signalled when pi exits.
 */
async function stopListener(port) {
	if (!IS_WINDOWS) return;
	let output = "";
	try {
		output = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return;
	}
	const pids = new Set();
	for (const line of output.split("\n")) {
		const cells = line.trim().split(/\s+/);
		if (cells.length >= 5 && cells[3] === "LISTENING" && cells[1].endsWith(`:${port}`)) pids.add(Number(cells[4]));
	}
	for (const pid of pids) await killTree(pid);
}

function copyFixture(fixtureDir, workdir, toolchain) {
	fs.cpSync(path.join(fixtureDir, "repo"), workdir, { recursive: true });
	const { setup } = fixtureConfig(fixtureDir);
	if (setup) execFileSync(toolchain.python, [path.join(fixtureDir, setup), workdir], { stdio: "inherit" });
	const git = (...args) => execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd: workdir, stdio: "ignore" });
	git("init", "-q");
	git("add", "-A");
	git("commit", "-q", "-m", "seed");
}

function runProcess(command, args, { cwd, env, timeoutMs, stdoutFile, stderrFile }) {
	return new Promise((resolve) => {
		const out = fs.openSync(stdoutFile, "w");
		const err = fs.openSync(stderrFile, "w");
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", out, err], detached: !IS_WINDOWS, windowsHide: true });
		fs.closeSync(out);
		fs.closeSync(err);
		let timedOut = false;
		const timer = setTimeout(async () => {
			timedOut = true;
			await killTree(child.pid);
		}, timeoutMs);
		child.once("error", () => {
			clearTimeout(timer);
			resolve({ code: null, timedOut });
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			// Anything the agent left running (a server it started) goes with the run.
			if (!IS_WINDOWS) {
				try {
					process.kill(-child.pid, "SIGTERM");
				} catch {
					// the group is already gone
				}
			}
			resolve({ code, timedOut });
		});
	});
}

/** Run the fixture's verifier. One that dies without a verdict (killed from outside, say) is tried once more. */
function verify(fixtureDir, workdir, toolchain) {
	let crash = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const output = execFileSync(toolchain.python, [path.join(fixtureDir, "verify.py"), workdir], { env: toolchain.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			return JSON.parse(output.trim().split("\n").pop());
		} catch (error) {
			try {
				return JSON.parse(String(error.stdout ?? "").trim().split("\n").pop());
			} catch {
				crash = String(error.stderr || error.message).trim().split("\n").pop();
			}
		}
	}
	return { pass: false, crashed: true, checks: {}, reasons: [`verifier crashed: ${crash}`] };
}

/** Sum the sessions of one run. Each session is counted once; children are separate files here. */
function measure(sessionDir, emptyLinks) {
	const empty = { sessions: 0, model_calls: 0, tool_calls: 0, bash_calls: 0, commands: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, total_tokens: 0, cost: 0 };
	if (!fs.existsSync(sessionDir)) return empty;
	let rows = [];
	try {
		const output = execFileSync(process.execPath, [path.join(ROOT, "tools", "trace-summary.mjs"), sessionDir, "--json", "--children", emptyLinks], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		rows = JSON.parse(output);
	} catch {
		return empty;
	}
	const total = { ...empty, sessions: rows.length };
	for (const row of rows) for (const key of Object.keys(empty)) if (key !== "sessions") total[key] += Number(row[key]) || 0;
	return total;
}

/** The provider's own words when it refused the run (rate or usage limit, bad credentials), else null. */
function providerError(eventsFile) {
	let text = "";
	try {
		text = fs.readFileSync(eventsFile, "utf8");
	} catch {
		return null;
	}
	const match = text.match(/"errorMessage":"((?:[^"\\]|\\.){0,400})/);
	if (!match) return null;
	const message = match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	return /\b(429|401|403)\b|limit|quota|rate|credit|unauthor/i.test(message) ? message : null;
}

/**
 * How the provider let the run down without refusing it, else null: the model call that ended the
 * run returned an error, or the run timed out while a model call had been sent and nothing had
 * come back. Either way the run says nothing about the lane.
 */
function providerFailure(eventsFile, timedOut) {
	let last = null;
	let lastAssistant = null;
	try {
		for (const line of fs.readFileSync(eventsFile, "utf8").split("\n")) {
			if (!line.trim()) continue;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			last = event;
			if (event.type === "message_end" && event.message?.role === "assistant") lastAssistant = event.message;
		}
	} catch {
		return null;
	}
	if (lastAssistant?.stopReason === "error") return `model call failed: ${String(lastAssistant.errorMessage ?? "no message").slice(0, 300)}`;
	if (timedOut && last?.type === "message_start" && last.message?.role === "assistant") return "model call got no response before the time limit";
	return null;
}

/** True when the agent went looking at the fixture's own files (the verifier or the answers). */
function peeked(eventsFile) {
	try {
		return /eval[\\/]+fixtures|verify\.py|reference_solution/.test(fs.readFileSync(eventsFile, "utf8"));
	} catch {
		return false;
	}
}

function sessionFiles(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith(".jsonl"));
}

// ------------------------------------------------------------- reporting ----

const median = (values) => {
	const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const show = (value, digits = 0) => (value == null ? "-" : value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits }));

function summarize(results) {
	const groups = new Map();
	for (const result of results.filter((entry) => !entry.provider_error && !entry.provider_failure && !entry.verifier_error)) {
		const key = `${result.lane}\u0000${result.model}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(result);
	}
	const header = ["lane", "model", "runs", "solved", "tokens/solved", "tokens (all)", "model calls", "cmds/bash call", "cache hit", "wall s"];
	const rows = [...groups.values()].map((group) => {
		const solved = group.filter((result) => result.pass);
		const hit = (result) => {
			const base = result.input + result.cache_read + result.cache_write;
			return base ? (100 * result.cache_read) / base : null;
		};
		return [
			group[0].lane,
			group[0].model,
			String(group.length),
			`${solved.length}/${group.length}`,
			show(median(solved.map((result) => result.total_tokens))),
			show(median(group.map((result) => result.total_tokens))),
			show(median(group.map((result) => result.model_calls)), 1),
			show(median(group.map((result) => (result.bash_calls ? result.commands / result.bash_calls : null))), 1),
			`${show(median(group.map(hit)), 0)}%`,
			show(median(group.map((result) => result.wall_s)), 0),
		];
	});
	const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
	const line = (cells) => `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(" | ")} |`;
	return [line(header), `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`, ...rows.map(line)].join("\n");
}

// ------------------------------------------------------------------ main ----

function selfTest(fixtureDir, toolchain) {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "onetool-selftest-"));
	const seed = path.join(base, "seed");
	copyFixture(fixtureDir, seed, toolchain);
	const checks = fixtureConfig(fixtureDir).seedChecks ?? [];
	for (const [tool, ...args] of checks) {
		execFileSync(tool + (IS_WINDOWS ? ".exe" : ""), args, { cwd: seed, env: toolchain.env, stdio: "ignore" });
	}
	console.log(`${path.basename(fixtureDir)}: seed repository passes ${checks.map((check) => check[0]).join(", ") || "(no seed checks)"}`);
	const before = verify(fixtureDir, seed, toolchain);
	if (before.pass) throw new Error("verifier passed the unsolved seed");
	console.log(`verifier rejects the unsolved seed (${before.reasons.length} reasons)`);
	execFileSync(toolchain.python, [path.join(fixtureDir, "reference_solution.py"), seed], { stdio: "inherit" });
	const after = verify(fixtureDir, seed, toolchain);
	if (!after.pass) throw new Error(`verifier rejected the reference solution: ${after.reasons.join("; ")}`);
	console.log("verifier accepts the reference solution");
	fs.rmSync(base, { recursive: true, force: true });
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const fixtureDir = path.join(ROOT, "eval", "fixtures", options.fixture);
	if (!fs.existsSync(path.join(fixtureDir, "task.md"))) fail(`No fixture "${options.fixture}" in eval/fixtures.`);
	const toolchain = ensureToolchain();

	if (options.selfTest) {
		const all = fs.readdirSync(path.join(ROOT, "eval", "fixtures")).filter((name) => fs.existsSync(path.join(ROOT, "eval", "fixtures", name, "task.md")));
		for (const name of options.fixtureGiven ? [options.fixture] : all) selfTest(path.join(ROOT, "eval", "fixtures", name), toolchain);
		return;
	}
	const { portEnv, lanes: fixtureLanes } = fixtureConfig(fixtureDir);
	options.lanes ??= fixtureLanes ?? DEFAULT_LANES;
	for (const lane of options.lanes) checkLane(lane);

	const piScript = findPiScript();
	const task = fs.readFileSync(path.join(fixtureDir, "task.md"), "utf8").trim();
	const baseAgentDir = path.resolve(options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const outDir = path.resolve(options.out ?? path.join(ROOT, "eval", "runs", stamp));
	fs.mkdirSync(outDir, { recursive: true });
	const emptyLinks = path.join(outDir, "no-links.jsonl");
	fs.writeFileSync(emptyLinks, "");
	const resultsFile = path.join(outDir, "results.jsonl");
	const placedCredentials = [];
	const results = [];
	// Work directories live outside this repository, so an agent exploring upwards from its
	// working directory does not walk into the fixture's verifier.
	const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "onetool-eval-"));
	let refusals = 0;
	let stopped = "";

	try {
		const agentDirs = Object.fromEntries(
			options.lanes.map((lane) => {
				const dir = path.join(outDir, "agent", lane);
				placedCredentials.push(...prepareAgentDir(lane, dir, baseAgentDir));
				return [lane, dir];
			}),
		);

		// Interleave lanes so a slow or flaky stretch of the provider hits them all alike.
		batch: for (let repeat = 1; repeat <= options.repeats; repeat++) {
			for (const model of options.models) {
				for (const lane of options.lanes) {
					const id = `${lane}_${model.replace(/[^A-Za-z0-9.-]+/g, "-")}_${repeat}`;
					const workdir = path.join(workRoot, id);
					const sessionDir = path.join(outDir, "sessions", id);
					fs.mkdirSync(sessionDir, { recursive: true });
					copyFixture(fixtureDir, workdir, toolchain);

					const env = { ...toolchain.env, PI_CODING_AGENT_DIR: agentDirs[lane], PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_SKIP_VERSION_CHECK: "1" };
					if (portEnv) env[portEnv] = String(await freePort()); // each run gets its own port
					delete env.ONETOOL_DEPTH;
					delete env.OLDPWD; // or `cd -` takes the agent to wherever this runner was started
					const args = [piScript, "-p", "--mode", "json", "--no-context-files", "--no-skills", "--no-prompt-templates", "--model", model, "--thinking", options.thinking, task];
					process.stdout.write(`${id} ... `);
					const started = Date.now();
					const run = await runProcess(process.execPath, args, { cwd: workdir, env, timeoutMs: options.timeout * 1000, stdoutFile: path.join(outDir, `${id}.events.jsonl`), stderrFile: path.join(outDir, `${id}.stderr.txt`) });
					const wall = (Date.now() - started) / 1000;

					if (portEnv) await stopListener(Number(env[portEnv]));
					const verdict = verify(fixtureDir, workdir, toolchain);
					const totals = measure(sessionDir, emptyLinks);
					const eventsFile = path.join(outDir, `${id}.events.jsonl`);
					const looked = peeked(eventsFile);
					// A run the provider refused says nothing about the lane. Keep it out of the table.
					const refused = verdict.pass === true ? null : providerError(eventsFile);
					const failed = verdict.pass === true || refused ? null : providerFailure(eventsFile, run.timedOut);
					const result = { id, lane, model, repeat, pass: verdict.pass === true && !looked, reasons: [...(verdict.reasons ?? []), ...(looked ? ["the agent read the fixture's own files"] : [])], provider_error: refused, provider_failure: failed, verifier_error: verdict.crashed ? verdict.reasons[0] : null, peeked: looked, exit_code: run.code, timed_out: run.timedOut, wall_s: Math.round(wall * 10) / 10, ...totals };
					results.push(result);
					fs.appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
					if (refused) {
						console.log(`NOT RUN  the provider refused: ${refused.slice(0, 200)}`);
						fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
						if (++refusals >= 2) {
							stopped = "Stopped early: the provider refused two runs in a row.";
							break batch;
						}
						continue;
					}
					refusals = 0;
					if (verdict.crashed) {
						console.log(`NOT COUNTED  ${verdict.reasons[0].slice(0, 200)}. Work directory kept: ${workdir}`);
						continue;
					}
					if (failed) {
						console.log(`NOT COUNTED  ${failed.slice(0, 200)}`);
						fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
						continue;
					}
					console.log(`${result.pass ? "solved" : "FAILED"}  ${show(result.total_tokens)} tokens, ${result.model_calls} model calls, ${show(wall, 0)}s${result.pass ? "" : `  (${result.reasons.join("; ").slice(0, 160)})`}`);
					if (sessionFiles(sessionDir).length === 0) console.log("  no session was recorded; see the .stderr.txt file for this run");
					if (!options.keepWork && result.pass) {
						try {
							fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
						} catch {
							// something still holds the directory; leave it rather than stop the batch
						}
					}
				}
			}
		}
	} finally {
		for (const file of placedCredentials) fs.rmSync(file, { force: true });
	}

	let kept = [];
	try {
		kept = fs.readdirSync(workRoot);
		if (kept.length === 0) fs.rmdirSync(workRoot);
	} catch {
		// nothing to tidy
	}
	const discarded = results.filter((entry) => entry.provider_error).length;
	const letDown = results.filter((entry) => entry.provider_failure).length;
	const unchecked = results.filter((entry) => entry.verifier_error).length;
	const table = summarize(results);
	const note = `Task: ${options.fixture}. Thinking: ${options.thinking}. Repeats: ${options.repeats}. Medians; "tokens/solved" is over solved runs only.`;
	fs.writeFileSync(path.join(outDir, "summary.md"), `${table}\n\n${note}\n`);
	console.log(`\n${table}\n\n${note}\nDetails: ${outDir}`);
	if (kept.length) console.log(`Work directories of unsolved runs: ${workRoot}`);
	if (discarded) console.log(`${discarded} run(s) were refused by the provider and are not in the table.`);
	if (letDown) console.log(`${letDown} run(s) ended on a failed or unanswered model call and are not in the table.`);
	if (unchecked) console.log(`${unchecked} run(s) could not be checked (the verifier crashed twice) and are not in the table.`);
	if (stopped) console.log(stopped);
}

main().catch((error) => {
	console.error(error.message ?? error);
	process.exit(1);
});
