#!/usr/bin/env node
// Explain where the tokens of a run-lanes batch went.
//
//   node eval/analyze.mjs <run folder> [more folders...] [--trace] [--big 15000] [--json]
//
// For every run it finds the largest tool result, the command that produced it, and how much
// of the run's total was spent after it (every later model call re-sends it). The summary
// groups runs by lane and model. --trace also prints each run call by call.

import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
	const options = { folders: [], trace: false, big: 15_000, json: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--trace") options.trace = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--big") options.big = Number.parseInt(argv[++i], 10);
		else if (arg.startsWith("--")) fail(`Unknown option: ${arg}`);
		else options.folders.push(arg);
	}
	if (options.folders.length === 0) fail("Give at least one run folder (eval/runs/<name>).");
	return options;
}

function fail(message) {
	console.error(message);
	console.error("Usage: node eval/analyze.mjs <run folder> [more folders...] [--trace] [--big 15000] [--json]");
	process.exit(2);
}

const oneLine = (text, length) => String(text ?? "").split(/\s+/).join(" ").trim().slice(0, length);
const textOf = (content) => (Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("") : "");

/** Read one run's event stream into model calls, each with its context size and tool calls. */
function readRun(eventsFile) {
	const calls = [];
	const resultSize = new Map();
	const resultText = new Map();
	for (const line of fs.readFileSync(eventsFile, "utf8").split("\n")) {
		if (!line.startsWith("{")) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type === "message_end" && event.message?.role === "assistant") {
			const usage = event.message.usage ?? {};
			const context = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			const tools = (event.message.content ?? []).filter((part) => part?.type === "toolCall").map((part) => ({ id: part.id, name: part.name, args: part.arguments ?? {} }));
			if (context + (usage.output ?? 0) === 0 && tools.length === 0) continue; // a refused or empty response
			calls.push({ context, output: usage.output ?? 0, tools });
		} else if (event.type === "tool_execution_end") {
			const text = textOf(event.result?.content);
			resultSize.set(event.toolCallId, text.length);
			resultText.set(event.toolCallId, text);
		}
	}
	for (const call of calls) {
		for (const tool of call.tools) {
			tool.chars = resultSize.get(tool.id) ?? 0;
			tool.backgrounded = /\bbackgrounded\b.*\bpid \d+/.test(resultText.get(tool.id) ?? "");
			tool.label = oneLine(tool.args.command ?? tool.args.path ?? JSON.stringify(tool.args), 110);
		}
	}
	return calls;
}

function analyzeRun(result, eventsFile, bigThreshold) {
	const calls = readRun(eventsFile);
	const total = calls.reduce((sum, call) => sum + call.context + call.output, 0);
	let largest = null;
	calls.forEach((call, index) => {
		for (const tool of call.tools) if (!largest || tool.chars > largest.chars) largest = { ...tool, call: index + 1 };
	});
	const isBig = largest != null && largest.chars >= bigThreshold;
	// Everything after the call that produced the largest result carries that result in its context.
	const after = isBig ? calls.slice(largest.call).reduce((sum, call) => sum + call.context + call.output, 0) : 0;
	const toolNames = {};
	for (const call of calls) for (const tool of call.tools) toolNames[tool.name] = (toolNames[tool.name] ?? 0) + 1;
	return {
		id: result.id,
		lane: result.lane,
		model: result.model,
		pass: result.pass,
		provider_error: result.provider_error ?? result.provider_failure ?? result.verifier_error ?? null,
		total_tokens: total,
		model_calls: calls.length,
		first_context: calls[0]?.context ?? 0,
		peak_context: calls.reduce((peak, call) => Math.max(peak, call.context), 0),
		largest_chars: largest?.chars ?? 0,
		largest_call: largest?.call ?? null,
		largest_command: largest ? `${largest.name}: ${largest.label}` : "",
		big: isBig,
		tokens_after_big: after,
		share_after_big: total ? after / total : 0,
		backgrounded: calls.some((call) => call.tools.some((tool) => tool.backgrounded)),
		tools: toolNames,
		calls,
	};
}

const median = (values) => {
	const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
	if (sorted.length === 0) return null;
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const show = (value) => (value == null ? "-" : Math.round(value).toLocaleString("en-US"));

function table(header, rows) {
	const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => String(row[column]).length)));
	const line = (cells) => `| ${cells.map((cell, column) => String(cell).padEnd(widths[column])).join(" | ")} |`;
	return [line(header), `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`, ...rows.map(line)].join("\n");
}

function main() {
	const options = parseArgs(process.argv.slice(2));
	const runs = [];
	for (const folder of options.folders) {
		const resultsFile = path.join(folder, "results.jsonl");
		if (!fs.existsSync(resultsFile)) fail(`${folder} has no results.jsonl; is it a run-lanes output folder?`);
		for (const line of fs.readFileSync(resultsFile, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const result = JSON.parse(line);
			const eventsFile = path.join(folder, `${result.id}.events.jsonl`);
			if (fs.existsSync(eventsFile)) runs.push(analyzeRun(result, eventsFile, options.big));
		}
	}
	const valid = runs.filter((run) => !run.provider_error && run.model_calls > 0);

	if (options.json) {
		console.log(JSON.stringify(valid.map(({ calls, ...rest }) => rest), null, 2));
		return;
	}

	const groups = new Map();
	for (const run of valid) {
		const key = `${run.model}\u0000${run.lane}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(run);
	}
	console.log(`Large result = a single tool result of ${options.big.toLocaleString("en-US")} characters or more.\n`);
	console.log(
		table(
			["model", "lane", "runs", "solved", "median tokens", "min-max", "runs with a large result", "median size of it", "median peak context", "tokens spent after it"],
			[...groups.values()].map((group) => {
				const big = group.filter((run) => run.big);
				const total = group.reduce((sum, run) => sum + run.total_tokens, 0);
				const after = group.reduce((sum, run) => sum + run.tokens_after_big, 0);
				return [
					group[0].model,
					group[0].lane,
					group.length,
					`${group.filter((run) => run.pass).length}/${group.length}`,
					show(median(group.map((run) => run.total_tokens))),
					`${show(Math.min(...group.map((run) => run.total_tokens)))}-${show(Math.max(...group.map((run) => run.total_tokens)))}`,
					`${big.length}/${group.length}`,
					big.length ? `${show(median(big.map((run) => run.largest_chars)))} chars` : "-",
					show(median(group.map((run) => run.peak_context))),
					total ? `${Math.round((100 * after) / total)}% of the lane's tokens` : "-",
				];
			}),
		),
	);

	console.log("\nPer run: the largest tool result and what produced it\n");
	console.log(
		table(
			["run", "solved", "tokens", "calls", "largest result", "at call", "tokens after it", "command"],
			valid.map((run) => [
				run.id,
				run.pass ? "yes" : "NO",
				show(run.total_tokens),
				run.model_calls,
				`${show(run.largest_chars)} chars${run.big ? " *" : ""}`,
				run.largest_call ?? "-",
				run.big ? `${show(run.tokens_after_big)} (${Math.round(100 * run.share_after_big)}%)` : "-",
				run.largest_command.slice(0, 90),
			]),
		),
	);

	const refused = runs.length - valid.length;
	if (refused) console.log(`\n${refused} run(s) were refused by the provider or made no model call and are left out.`);

	if (options.trace) {
		for (const run of valid) {
			console.log(`\n== ${run.id}  ${show(run.total_tokens)} tokens, ${run.model_calls} model calls${run.backgrounded ? ", used automatic backgrounding" : ""}`);
			run.calls.forEach((call, index) => {
				if (call.tools.length === 0) console.log(`  ${String(index + 1).padStart(2)}. context ${show(call.context).padStart(7)}  answer`);
				for (const tool of call.tools) {
					console.log(`  ${String(index + 1).padStart(2)}. context ${show(call.context).padStart(7)}  ${tool.name.padEnd(10)} -> ${show(tool.chars).padStart(7)} chars${tool.chars >= options.big ? " *" : "  "} ${tool.backgrounded ? "[backgrounded] " : ""}${tool.label}`);
				}
			});
		}
	}
}

main();
