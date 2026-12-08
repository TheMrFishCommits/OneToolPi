import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "onetool.mjs");
const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: "utf8" });
const agentDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "onetool-agent-"));
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

test("apply then revert leaves an empty agent directory empty", () => {
	const dir = agentDir();
	run("apply", "--agent-dir", dir);
	const settings = read(dir, "settings.json");
	assert.deepEqual(settings.defaultTools, ["bash", "view_media"]);
	assert.equal(settings.extensions.length, 1);
	assert.match(settings.extensions[0], /extension\/index\.ts$/);
	assert.ok(fs.existsSync(path.join(dir, "SYSTEM.md")));
	assert.ok(fs.existsSync(path.join(dir, "onetool.json")));

	run("revert", "--agent-dir", dir);
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("apply preserves existing settings and prompt, revert restores them", () => {
	const dir = agentDir();
	const original = { defaultModel: "some-model", extensions: ["-builtin:mcp"], defaultTools: ["+grep"], packages: ["npm:something"] };
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(original, null, 2));
	fs.writeFileSync(path.join(dir, "SYSTEM.md"), "my own prompt\n");

	run("apply", "--agent-dir", dir);
	run("apply", "--agent-dir", dir); // idempotent: the original values must survive a second apply
	const applied = read(dir, "settings.json");
	assert.equal(applied.defaultModel, "some-model");
	assert.deepEqual(applied.packages, ["npm:something"]);
	assert.equal(applied.extensions.length, 2);
	assert.equal(applied.extensions[0], "-builtin:mcp");
	assert.deepEqual(applied.defaultTools, ["bash", "view_media"]);
	assert.equal(fs.readFileSync(path.join(dir, "SYSTEM.md.before-onetool"), "utf8"), "my own prompt\n");

	run("revert", "--agent-dir", dir);
	assert.deepEqual(read(dir, "settings.json"), original);
	assert.equal(fs.readFileSync(path.join(dir, "SYSTEM.md"), "utf8"), "my own prompt\n");
	assert.equal(fs.existsSync(path.join(dir, "onetool.json")), false);
	assert.equal(fs.existsSync(path.join(dir, "SYSTEM.md.before-onetool")), false);
});

test("--no-media declares bash only, --dry-run writes nothing", () => {
	const dir = agentDir();
	run("apply", "--agent-dir", dir, "--dry-run");
	assert.deepEqual(fs.readdirSync(dir), []);
	run("apply", "--agent-dir", dir, "--no-media");
	assert.deepEqual(read(dir, "settings.json").defaultTools, ["bash"]);
});
