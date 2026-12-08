# What OneToolPi changes

Everything this project changes about a pi install and about how pi behaves, and where it departs from the design it follows.

## 1. Changes to the pi install

Made by `node scripts/onetool.mjs apply`, undone by `revert`. All of it is in pi's agent directory (`~/.pi/agent` unless `PI_CODING_AGENT_DIR` or `--agent-dir` says otherwise).

| # | File | Change | Undone by `revert` |
|---|---|---|---|
| 1 | `settings.json` → `extensions` | Appends the absolute path of this checkout's `extension/index.ts` | Entry removed; key removed if it did not exist before |
| 2 | `settings.json` → `defaultTools` | Set to `["bash", "view_media"]` (`["bash"]` with `--no-media`) | Previous value restored, or key removed |
| 3 | `SYSTEM.md` | Written from `prompts/SYSTEM.md`. A pre-existing file is first copied to `SYSTEM.md.before-onetool` | Backup restored, or file removed. Left alone if you edited it after apply |
| 4 | `onetool.json` | Created. Holds the previous values of 1 to 3 | Removed |

Not touched: pi itself, `auth.json`, `models.json`, packages, sessions, project `.pi/` directories, anything outside the agent directory.

Per-invocation flags still win over these settings, so `pi --tools read,bash,edit,write` or `pi -ne` gives you stock tools at any time. `SYSTEM.md` applies whenever no `--system-prompt` is passed.

## 2. What the model sees

| | Stock pi | OneToolPi |
|---|---|---|
| Declared tools | `read`, `bash`, `edit`, `write` | `bash`, `view_media` |
| System prompt | pi's default: role line, tool list, rules, a block of pointers to pi's own documentation | Three lines: use bash for everything and verify your work; keep notes in `notes/`; delegate with `pi -p`; be brief |
| Tokens before the first user message | 1,172 | about 370 |

pi still appends the working directory, and any `AGENTS.md` context files it finds, to the prompt.

## 3. The `bash` tool

The extension registers a tool named `bash`, which replaces pi's built-in one.

| Behaviour | Stock | OneToolPi |
|---|---|---|
| Parameters | `command`, `timeout` (seconds) | `command`, `description`, `async_after_ms`. No timeout parameter; the model can write `timeout 60 …` |
| Missing `description` | n/a | Accepted and treated as empty, so a model that omits it does not lose a turn to a schema error |
| Process | Fresh shell per call | Same. On Linux and macOS it also gets its own process group |
| stdin | Inherited from pi | Closed |
| Long-running commands | Block | At `async_after_ms` (default 120,000) the call returns and the command keeps running. Its output keeps going to `.onetool/tasks/bash-<id>.log` |
| Background result | n/a | Output so far, then `[still running after Ns · backgrounded · pid P · log: PATH · stop: COMMAND]` |
| Background exit | n/a | `[exit N · Ns]` is appended to the log when the command finishes |
| Output shaping | Last 2,000 lines or 50 KB | First 400 and last 400 lines. Single lines are cut at 2,000 characters and the whole result at 64 KB |
| Truncation notice | Names a temp file | Names the log file and says how to read a slice |
| Result footer | None | `[exit N · Ns]`, or `[killed by SIGNAL · Ns]`, or `[aborted by the user after Ns]` |
| Error flag | Non-zero exit | Non-zero exit, abort, or failure to start |
| Interrupt (Esc) | Kills the process tree | Same while in the foreground. A backgrounded command is not affected |
| Session end | n/a | Background commands are stopped unless `ONETOOL_KEEP_BG=1` |
| Environment | `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL` | The same, plus `PI_CODING_AGENT`, `ONETOOL_DEPTH`, `ONETOOL_PARENT_SESSION`, `ONETOOL_ROOT_STATE` |
| Result for codemode scripts | `output`, `truncated`, `full_output_path`, `exit_code`, `wall_time_seconds` | The same fields plus `backgrounded`, `pid`, `log_path`. `exit_code` is absent while a command is still running |
| TUI | Shows the command | Shows `description` as a title above the command |

Logs of calls that finish without truncation are deleted straight away. Logs older than seven days are pruned at session start.

## 4. Added

| Addition | What it does |
|---|---|
| `view_media` tool | Returns an image file (PNG, JPEG, GIF, WebP) to the model through pi's own image loader. Removed from the declared tools while the active model has no image input, restored when it does |
| Guard (`tool_call` hook) | Flags a short list of commands: recursive delete of `/`, the home directory or `..`; force push; disk formatting and raw device writes; shutdown; piping a download into a shell; registry deletes; a fork bomb. Interactive sessions ask; print mode blocks and tells the model why. `ONETOOL_GUARD=off` disables it |
| Nesting limit | A session started more than `ONETOOL_MAX_DEPTH` (default 2) levels below another agent exits with status 3 before any model call |
| Child session record | A session started from another agent's bash call appends `{parent, child}` to `<root state>/children.jsonl`, so `tools/trace-summary.mjs` can add a child's tokens to its parent's |
| Git exclude | On the first bash call in a repository, `.onetool/` is added to `.git/info/exclude` (local to the clone, never committed). Skipped when `ONETOOL_STATE_DIR` points elsewhere |
| `python3` shim | Windows only, and only when `python3` fails in Git Bash while `python` works: `shims/` is put first on `PATH` for the agent's commands |
| `/bg` command | For the user, not the model: lists background commands; `/bg kill <id\|all>` stops them |

## 5. Departures from the reference design

The talk's agent is described on its slides; this is where OneToolPi differs, and why.

| Reference | OneToolPi | Why |
|---|---|---|
| Backgrounded call returns a pid and log path; the model stops it with `kill` | Also returns the exact stop command | `kill <pid>` does not stop a process tree on Windows, and on Linux the right target is the process group |
| `description` is required | Required in the schema, tolerated when missing | Weaker models leave it out |
| 400 head and 400 tail lines | The same, plus a per-line and a total size cap | One very long line would otherwise fill the context |
| Background log is the only record | The exit status is appended to the log | Otherwise the model cannot tell from the log whether the command succeeded |
| Image viewer always present | Hidden for models without image input | Declaring it costs tokens on every request for no benefit |
| Isolation and policy sit outside the model | A pattern guard inside pi; isolation is left to where you run pi | pi has no sandbox |
| Agent invokes itself through its own CLI | `pi -p`, with a depth limit | Nothing else stops unbounded recursion |

## 6. Not implemented

- Describing images to text-only models through a second, vision-capable model.
- Media other than images.
- A broad evaluation suite. `eval/run-lanes.mjs` compares stock pi, stock bash-only and OneToolPi on three tasks (a multi-file rename, a job that needs a running service and prints a large log, and a change specified only in a screenshot). Nothing covers delegation to child agents or bulk data work.

## 7. Evaluation runner

`eval/run-lanes.mjs` changes nothing in your pi install. For each lane it builds a throwaway agent directory under `eval/runs/<time>/agent/<lane>/`, links or copies `auth.json`, `models.json` and `models-store.json` into it from your agent directory, and removes those three files when the run ends. The `bash` lane's directory gets a `settings.json` with `defaultTools: ["bash"]`; the `onetool` lane's gets `scripts/onetool.mjs apply`. The `onetool-nomedia` lane applies with `--no-media`. Sessions are written under the run folder through `PI_CODING_AGENT_SESSION_DIR`. Working copies of the task go under the system temp folder and are removed when a run is solved. It also creates `eval/.venv` once. `eval/analyze.mjs` only reads a run folder.

A fixture is a folder under `eval/fixtures/` holding `task.md` (the prompt), `repo/` (the starting project), `verify.py` (prints a JSON verdict), `reference_solution.py` (used by `--self-test`) and an optional `fixture.json`: `setup` names a script that generates input data into each fresh copy, `portEnv` names a variable that receives a free port for each run, and `seedChecks` lists commands that must pass on the untouched project. The `ledger-sync` service stops itself after five minutes, so a run that leaves it behind does not leak a process for long.
