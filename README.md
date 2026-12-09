# OneToolPi

A one-tool harness for the [pi coding agent](https://pi.dev): the model gets `bash`, an image viewer, a three-line system prompt, and nothing else.

It follows the design Philipp Schmid describes in his AI Engineer Code Summit 2026 talk, "I deleted 90% of my harness (And It Got Better)": give the model a computer instead of a toolbox, let the harness absorb the protections that separate file tools used to provide, and measure tokens per solved task instead of accuracy alone.

Stock pi can already run with only its built-in shell tool (`pi --tools bash`). OneToolPi replaces that tool with one that behaves the way the talk's reference agent does, and adds the pieces around it.

## What you get

| | Stock pi `bash` | OneToolPi `bash` |
|---|---|---|
| Long-running commands | Block until they exit or time out | Move to the background after `async_after_ms` (default 120 s) and keep running. The call returns the pid, a log path and a stop command |
| Long output | Last 2,000 lines or 50 KB | First 400 and last 400 lines, with a marker naming the file that holds everything and how to read a slice of it |
| Diagnostics | Error on non-zero exit | Every result ends with exit status and duration |
| Parameters | `command`, `timeout` | `command`, `description` (a short line shown to the user), `async_after_ms` |
| stdin | Inherited | Closed, so a command that reads stdin cannot hang the turn |

Plus:

- **`view_media`**: shows an image file to the model. A shell cannot deliver pixels, so this is the one extra tool. It is hidden automatically when the active model does not accept images.
- **A short system prompt** ([prompts/SYSTEM.md](prompts/SYSTEM.md)). No rules about which commands to use.
- **Subagents, plans and memory without tools**: the model runs `pi -p "<task>" > notes/<name>.md` to delegate and keeps plans as Markdown in `notes/`. A nesting limit stops runaway recursion, and child sessions are recorded so their tokens can be added to the parent's.
- **A clean workspace**: harness state lives in `.onetool/`, which is added to `.git/info/exclude` so it never shows up in `git status`.
- **A guard** that asks before (or, without a UI, blocks) a short list of commands that are destructive beyond the workspace.
- **Measurement tools** for the size of the prompt and the cost of a session.

Measured on pi 1.8.0, system prompt plus tool definitions before the first user message (o200k tokens):

| Configuration | Tokens |
|---|---|
| pi defaults (`read`, `bash`, `edit`, `write`) | 1,172 |
| `pi --tools bash` | 589 |
| OneToolPi (`bash` + `view_media`) | about 370 |

## Requirements

- pi 1.8 or later
- Node.js 22 or later
- bash. On Windows that means Git for Windows; pi already needs it.

## Use it

Try it for one session without changing anything:

```sh
git clone https://github.com/TheMrFishCommits/OneToolPi
pi -ne -e OneToolPi/extension/index.ts --tools bash,view_media --system-prompt OneToolPi/prompts/SYSTEM.md
```

Make it pi's default:

```sh
node OneToolPi/scripts/onetool.mjs apply     # configure pi
node OneToolPi/scripts/onetool.mjs status    # show what is in place
node OneToolPi/scripts/onetool.mjs revert    # put everything back
```

`apply` is idempotent and takes `--agent-dir <dir>`, `--no-media` and `--dry-run`. Keep the checkout where it is afterwards: pi loads the extension from it.

### What `apply` changes

Three files in pi's agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`), and nothing else:

| File | Change |
|---|---|
| `settings.json` | Adds this repo's `extension/index.ts` to `extensions`. Sets `defaultTools` to `["bash", "view_media"]`. Other settings are left alone |
| `SYSTEM.md` | Replaced with `prompts/SYSTEM.md`, which replaces pi's default system prompt. An existing file is kept as `SYSTEM.md.before-onetool` |
| `onetool.json` | New. Records the previous values so `revert` can restore them |

[CHANGES.md](CHANGES.md) lists every behavioural difference from stock pi and from the talk's reference design.

## What a tool result looks like

```text
$ pytest -q
...
[exit 0 · 3.2s]
```

```text
$ seq 1 5000
1
...
400
[… 4,200 lines omitted · full output: .onetool/tasks/bash-6a74.log · read a slice with sed -n 'A,Bp' or search it with grep]
4601
...
5000
[exit 0 · 0.1s]
```

```text
$ pnpm dev
ready on http://localhost:3000
[still running after 120.0s · backgrounded · pid 4182 · log: .onetool/tasks/bash-6a74.log · stop: kill -- -4182]
```

When a backgrounded command finishes, its exit status is appended to its log, so a later `tail` shows how it ended. `/bg` lists background commands for the person at the keyboard and `/bg kill <id|all>` stops them. Background commands are stopped when the session ends.

## Settings

Environment variables, all optional:

| Variable | Default | Effect |
|---|---|---|
| `ONETOOL_GUARD` | on | `off` disables the destructive-command guard |
| `ONETOOL_KEEP_BG` | unset | `1` leaves background commands running when the session ends |
| `ONETOOL_MAX_DEPTH` | `2` | How deep agents may start other agents |
| `ONETOOL_STATE_DIR` | `<cwd>/.onetool` | Where task logs go |
| `ONETOOL_SHELL` | auto | Path to bash. pi's `shellPath` setting is also honoured |

## Measure it

How many tokens the model reads before your prompt:

```sh
PI_DUMP_FILE=turn0.json pi -p x --no-session -e tools/dump-turn0.ts < /dev/null
python tools/count_tokens.py turn0.json   # needs: pip install tiktoken
```

What a session cost: model calls, tool calls, how many shell commands the model chained into each bash call, tokens and cache hit rate. Child agents are added to the session that started them.

```sh
node tools/trace-summary.mjs ~/.pi/agent/sessions/<project>/                 # every session in a folder
node tools/trace-summary.mjs <session.jsonl> --trajectory                    # plus one line per model call
pi -p --mode json "<task>" < /dev/null | node tools/trace-summary.mjs -      # straight from a run
```

`--json` prints objects instead of a table, and `--price in,out,cacheRead,cacheWrite` (USD per million tokens) adds a comparable cost column for models that report none. The trajectory looks like this, with the number of chained commands in brackets:

```text
1 [2] rg "charge_customer" -n && find . -maxdepth 4 -not -path '*/.*'
2 [5] python3 - <<'EOF'
3 [1] git status --short
4 answer
```

## Compare it against stock pi

Do this before trusting any of it for your model. The runner puts one task through three configurations and reports what each cost:

```sh
node eval/run-lanes.mjs --model <provider/id> --repeats 3
```

| Lane | What runs |
|---|---|
| `default` | Stock pi: `read`, `bash`, `edit`, `write` and pi's own prompt |
| `bash` | Stock pi with only its built-in `bash` |
| `onetool` | OneToolPi |
| `onetool-nomedia` | OneToolPi without `view_media`. Not run unless named in `--lanes` or by the fixture |
| `onetool+<name>` | OneToolPi with an extra prompt line from `eval/prompt-variants.json`, to test whether the line earns its place. Names can be joined: `onetool+peek+batch` |

There are four tasks, chosen with `--fixture`:

| Fixture | Task | What it stresses |
|---|---|---|
| `billing-rename` (default) | Rename a parameter across a small Python service, move its callers off deprecated aliases, and leave `ruff`, `pyright` and `pytest` passing | Multi-file edits and verification |
| `ledger-sync` | Get a reconciliation job to pass. It needs a rates service that the agent must start and keep running, and it prints about 5,000 log lines with the telling warning on line 2 and the failure on the last line | A long-running process and large output |
| `screenshot-spec` | Update shipping prices to match a table that exists only as a screenshot. Runs all four lanes by default | Whether the model can see an image, and what it costs when it cannot |
| `order-audit` | Check 80 order files against a page of pricing rules and write a CSV saying which stated totals are wrong | Repeated work over many items: one small program, or many calls |

A verifier decides whether each run solved the task. The output is one row per lane and model: runs solved, median tokens per solved run, model calls, shell commands per bash call, cache hit rate and wall time, with every session and event stream kept under `eval/runs/`.

Things to know:

- Each lane runs in its own pi agent directory, so your normal pi configuration is neither used nor changed. Your credentials and model definitions are linked into it (copied where links are not allowed) and removed when the run ends.
- The first run creates `eval/.venv` with pytest, ruff and pyright, and every lane gets the same toolchain. It needs Python 3 with venv support (on Debian or Ubuntu: `sudo apt install python3-venv`).
- It makes real model calls. One run of this task is in the tens of thousands of tokens.
- `--model` can be repeated, `--lanes` selects lanes, and `--self-test` checks every fixture and verifier without calling a model.
- A run the provider refuses (a rate or usage limit, for example) is recorded as not run and left out of the table, and the batch stops after two refusals in a row.
- A run that ends on a failed model call (the provider reports the model is unavailable, say), or that times out with a model call sent and nothing back, is recorded as not counted and left out of the table too. The batch carries on.
- Run one batch at a time on a machine. An agent that stops its server with a kill-everything command (`taskkill /F /IM python.exe`) takes another batch's processes with it, its verifier included. A verifier that dies without a verdict is tried once more; if it dies again the run is recorded as not counted.
- Each run works in a fresh directory under the system temp folder, outside this repository, so an agent exploring upwards does not find the verifier. A run whose agent reads the fixture's own files anyway is counted as unsolved.

Then see where the tokens went:

```sh
node eval/analyze.mjs eval/runs/<folder> --trace
```

For each run this finds the largest tool result, the command that produced it, and how much of the run's total came after it, since every later model call re-sends it. In practice one large result early in a run, such as printing a whole data file, decides most of the cost. The summary groups this by lane and model, and `--trace` prints each run call by call with the context size at every step.

The talk's own numbers show the saving depends on the model: a strong model chains several commands into each call and used 1.4 to 3 times fewer tokens with bash alone, while a weaker one worked file by file and saw little change on code edits. Run each lane several times; single runs are noisy.

## Platforms

- **Linux and macOS**: each command runs in its own process group. The stop command is `kill -- -<pid>`.
- **Windows**: commands run in Git Bash. The stop command is `taskkill //PID <pid> //T //F`. If `python3` is the Microsoft Store stub but `python` works, a forwarding shim is put on `PATH` for the agent's commands only.

The test suite runs on Ubuntu and Windows in CI: `node --test`.

Checked end to end with real pi sessions (background a command, tail its log, stop it, start a child agent) on Windows 11 with Git Bash and on Ubuntu 26.04 under WSL2, pi 1.8.0. macOS is untested.

On WSL, install Node and pi inside the distribution: the Windows `npm` is visible on `PATH` there and installs a pi that cannot run Linux commands.

## Safety

pi has no sandbox: tools run with your permissions, and a shell is the widest tool there is. The guard is a seatbelt against a few obvious mistakes, not a security boundary, because shell text cannot be analysed reliably. Run the agent somewhere you can afford to lose: a container, a VM, or WSL.

## Limits

- `view_media` handles images only, and does nothing for models without image input beyond hiding itself.
- The guard matches patterns. It will miss things and can be turned off.
- pi version drift: the extension overrides a built-in tool by name and relies on pi's extension API as of 1.8.

## What comes after

The talk and the second post below argue the next step is a single tool that runs code against typed tools. pi ships that as `codemode`; OneToolPi's `bash` returns structured results so scripts can call it:

```sh
pi --tools bash,codemode
```

## References

- Philipp Schmid, "I deleted 90% of my harness (And It Got Better)", AI Engineer Code Summit, November 2026: [talk page](https://ai.engineer/code/2026/talks/philipp-schmid), [video](https://www.youtube.com/watch?v=AnUH-wLTizU)
- Philipp Schmid, [How Foundational Models Became Superhuman in Bash](https://www.philschmid.de/superhuman-bash)
- Philipp Schmid, [Why Agents Are Soon Only Going to Have 1 Tool](https://www.philschmid.de/code-mode)
- [pi](https://pi.dev), the coding agent this configures

This project is an independent implementation of ideas from those sources and is not affiliated with their authors.

## License

[MIT](LICENSE)
