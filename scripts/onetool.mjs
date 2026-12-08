#!/usr/bin/env node
// Apply, revert or inspect the OneToolPi configuration of a pi install.
//
//   node scripts/onetool.mjs apply   [--agent-dir <dir>] [--no-media] [--dry-run]
//   node scripts/onetool.mjs revert  [--agent-dir <dir>] [--dry-run]
//   node scripts/onetool.mjs status  [--agent-dir <dir>]
//
// Touches three things in pi's agent directory (default ~/.pi/agent) and nothing else:
//   settings.json  adds this repo's extension to "extensions", sets "defaultTools"
//   SYSTEM.md      replaced with prompts/SYSTEM.md (an existing file is kept as SYSTEM.md.before-onetool)
//   onetool.json   a record of what was there before, used by `revert`

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_ENTRY = path.join(ROOT, "extension", "index.ts").split(path.sep).join("/");
const PROMPT_SOURCE = path.join(ROOT, "prompts", "SYSTEM.md");
const MANIFEST_NAME = "onetool.json";
const PROMPT_BACKUP_NAME = "SYSTEM.md.before-onetool";
const SCHEMA_URL = "https://pi.dev/schemas/settings.schema.json";

function parseArgs(argv) {
	const [command, ...rest] = argv;
	const options = { command, agentDir: undefined, media: true, dryRun: false };
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--agent-dir") options.agentDir = rest[++i];
		else if (arg === "--no-media") options.media = false;
		else if (arg === "--dry-run") options.dryRun = true;
		else fail(`Unknown option: ${arg}`);
	}
	return options;
}

function fail(message) {
	console.error(message);
	console.error("Usage: node scripts/onetool.mjs <apply|revert|status> [--agent-dir <dir>] [--no-media] [--dry-run]");
	process.exit(2);
}

function resolveAgentDir(explicit) {
	const dir = explicit ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	return path.resolve(dir.replace(/^~(?=$|[\\/])/, os.homedir()));
}

function readJson(file) {
	if (!fs.existsSync(file)) return undefined;
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		console.error(`Cannot parse ${file}: ${error.message}\nFix or remove it and run again; nothing was changed.`);
		process.exit(1);
	}
}

function writeJson(file, value, dryRun) {
	if (dryRun) return;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const sameEntry = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const isOurEntry = (entry, manifest) =>
	typeof entry === "string" && (sameEntry(entry, EXTENSION_ENTRY) || (manifest?.extensionEntry && sameEntry(entry, manifest.extensionEntry)));

function apply({ agentDir, media, dryRun }) {
	const settingsFile = path.join(agentDir, "settings.json");
	const promptFile = path.join(agentDir, "SYSTEM.md");
	const manifestFile = path.join(agentDir, MANIFEST_NAME);
	const promptBackup = path.join(agentDir, PROMPT_BACKUP_NAME);

	const existingManifest = readJson(manifestFile);
	const settingsBefore = readJson(settingsFile);
	const settings = { ...(settingsBefore ?? { $schema: SCHEMA_URL }) };
	const ourPrompt = fs.readFileSync(PROMPT_SOURCE, "utf8");
	const changes = [];

	// Remember the pre-OneToolPi state once; a second `apply` must not overwrite it.
	const previous = existingManifest?.previous ?? {
		hadSettings: settingsBefore !== undefined,
		extensions: settingsBefore?.extensions ?? null,
		defaultTools: settingsBefore?.defaultTools ?? null,
		systemPrompt: fs.existsSync(promptFile) ? "backed-up" : "absent",
	};

	const extensions = (settings.extensions ?? []).filter((entry) => !isOurEntry(entry, existingManifest));
	extensions.push(EXTENSION_ENTRY);
	if (JSON.stringify(extensions) !== JSON.stringify(settings.extensions)) changes.push(`settings.json: "extensions" now includes ${EXTENSION_ENTRY}`);
	settings.extensions = extensions;

	const defaultTools = media ? ["bash", "view_media"] : ["bash"];
	if (JSON.stringify(defaultTools) !== JSON.stringify(settings.defaultTools)) {
		changes.push(`settings.json: "defaultTools" ${JSON.stringify(settings.defaultTools ?? "(pi default: read, bash, edit, write)")} -> ${JSON.stringify(defaultTools)}`);
	}
	settings.defaultTools = defaultTools;

	const currentPrompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : undefined;
	if (currentPrompt !== ourPrompt) {
		if (currentPrompt !== undefined && !fs.existsSync(promptBackup)) {
			changes.push(`SYSTEM.md: existing file kept as ${PROMPT_BACKUP_NAME}`);
			if (!dryRun) fs.copyFileSync(promptFile, promptBackup);
		}
		changes.push("SYSTEM.md: replaced with prompts/SYSTEM.md (pi's default system prompt is no longer used)");
		if (!dryRun) {
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(promptFile, ourPrompt);
		}
	}

	writeJson(settingsFile, settings, dryRun);
	writeJson(manifestFile, { version: 1, appliedAt: new Date().toISOString(), root: ROOT.split(path.sep).join("/"), extensionEntry: EXTENSION_ENTRY, previous }, dryRun);

	console.log(`${dryRun ? "Would apply" : "Applied"} OneToolPi to ${agentDir}`);
	for (const change of changes) console.log(`  - ${change}`);
	if (changes.length === 0) console.log("  (already up to date)");
	console.log(`  - ${MANIFEST_NAME}: records the previous values for \`revert\``);
	console.log("\nPlain `pi` now starts with one tool (bash) plus view_media. Undo with: node scripts/onetool.mjs revert");
}

function revert({ agentDir, dryRun }) {
	const settingsFile = path.join(agentDir, "settings.json");
	const promptFile = path.join(agentDir, "SYSTEM.md");
	const manifestFile = path.join(agentDir, MANIFEST_NAME);
	const promptBackup = path.join(agentDir, PROMPT_BACKUP_NAME);

	const manifest = readJson(manifestFile);
	if (!manifest) {
		console.log(`OneToolPi is not applied to ${agentDir} (no ${MANIFEST_NAME}). Nothing to do.`);
		return;
	}
	const previous = manifest.previous ?? {};
	const settings = readJson(settingsFile) ?? {};
	const changes = [];

	const remaining = (settings.extensions ?? []).filter((entry) => !isOurEntry(entry, manifest));
	if (remaining.length === 0 && previous.extensions == null) delete settings.extensions;
	else settings.extensions = remaining;
	changes.push('settings.json: removed the OneToolPi entry from "extensions"');

	if (previous.defaultTools == null) delete settings.defaultTools;
	else settings.defaultTools = previous.defaultTools;
	changes.push(`settings.json: "defaultTools" restored to ${JSON.stringify(previous.defaultTools ?? "(pi default)")}`);

	const onlySchemaLeft = Object.keys(settings).every((key) => key === "$schema");
	if (!previous.hadSettings && onlySchemaLeft) {
		changes.push("settings.json: removed (there was none before)");
		if (!dryRun) fs.rmSync(settingsFile, { force: true });
	} else {
		writeJson(settingsFile, settings, dryRun);
	}

	const ourPrompt = fs.readFileSync(PROMPT_SOURCE, "utf8");
	const currentPrompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : undefined;
	if (currentPrompt === undefined) {
		changes.push("SYSTEM.md: already absent");
	} else if (currentPrompt !== ourPrompt) {
		changes.push("SYSTEM.md: left alone, it was edited after apply");
	} else if (fs.existsSync(promptBackup)) {
		changes.push(`SYSTEM.md: restored from ${PROMPT_BACKUP_NAME}`);
		if (!dryRun) fs.renameSync(promptBackup, promptFile);
	} else {
		changes.push("SYSTEM.md: removed (pi's default system prompt is back)");
		if (!dryRun) fs.rmSync(promptFile, { force: true });
	}

	if (!dryRun) fs.rmSync(manifestFile, { force: true });
	console.log(`${dryRun ? "Would revert" : "Reverted"} OneToolPi in ${agentDir}`);
	for (const change of changes) console.log(`  - ${change}`);
}

function status({ agentDir }) {
	const settings = readJson(path.join(agentDir, "settings.json"));
	const manifest = readJson(path.join(agentDir, MANIFEST_NAME));
	const promptFile = path.join(agentDir, "SYSTEM.md");
	const ourPrompt = fs.readFileSync(PROMPT_SOURCE, "utf8");
	const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : undefined;
	const extensionListed = (settings?.extensions ?? []).some((entry) => isOurEntry(entry, manifest));

	console.log(`Agent directory : ${agentDir}`);
	console.log(`Applied         : ${manifest ? `yes, ${manifest.appliedAt}` : "no"}`);
	console.log(`Extension listed: ${extensionListed ? "yes" : "no"}${manifest && !sameEntry(manifest.extensionEntry, EXTENSION_ENTRY) ? " (from a different checkout; run apply again)" : ""}`);
	console.log(`defaultTools    : ${JSON.stringify(settings?.defaultTools ?? "(pi default: read, bash, edit, write)")}`);
	console.log(`SYSTEM.md       : ${prompt === undefined ? "absent (pi default prompt)" : prompt === ourPrompt ? "OneToolPi prompt" : "a different prompt"}`);
	console.log(`Extension file  : ${EXTENSION_ENTRY}${fs.existsSync(EXTENSION_ENTRY) ? "" : " (missing!)"}`);
}

const options = parseArgs(process.argv.slice(2));
const agentDir = resolveAgentDir(options.agentDir);
if (options.command === "apply") apply({ ...options, agentDir });
else if (options.command === "revert") revert({ ...options, agentDir });
else if (options.command === "status") status({ agentDir });
else fail(options.command ? `Unknown command: ${options.command}` : "Missing command.");
