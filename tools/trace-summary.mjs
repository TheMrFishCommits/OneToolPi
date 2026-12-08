#!/usr/bin/env node
// trace-summary.mjs - what did a pi coding-agent run cost?
//
// Reads pi session files (JSONL, see pi's docs/session-format.md) or a
// `pi --mode json` event stream (docs/json.md) and prints one row per session:
// total tokens, model calls, tool calls, and how many shell commands the model
// chained into each `bash` tool call.
//
//   node tools/trace-summary.mjs <session.jsonl | dir | -> [more...]
//        [--json] [--trajectory] [--children <file>]
//        [--price in,out,cacheRead,cacheWrite]
//
// No dependencies. Node >= 20.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const USAGE_LINE =
  'usage: trace-summary.mjs <session.jsonl | dir | -> [more...] [--json] [--trajectory] ' +
  '[--children <file>] [--price in,out,cacheRead,cacheWrite]';

const USAGE = [
  USAGE_LINE,
  '  dir                 every *.jsonl in the directory (not recursive)',
  '  -                   read a `pi --mode json` event stream from stdin',
  '  --json              print an array of objects instead of a table',
  '  --trajectory        also list every model call',
  '  --children <file>   JSONL of {"parent": <session>, "child": <session>} links;',
  '                      default: .onetool/children.jsonl beside or above the first session,',
  '                      or in the working directory named in its header',
  '  --price a,b,c,d     USD per million tokens (input, output, cacheRead, cacheWrite);',
  '                      adds a shadow_cost column',
].join('\n');

// ---------------------------------------------------------------------------
// Counting shell commands
// ---------------------------------------------------------------------------

// Frames that are opened and closed by shell keywords rather than by brackets.
const KEYWORD_FRAMES = new Set(['if', 'loop', 'case', 'brace', 'cond']);
const PAREN_FRAMES = new Set(['paren', 'cmdsub']);
const BACKTICK_FRAME = new Set(['bt']);

/**
 * Count the top-level statements in a shell command string.
 *
 * Statements are separated by `&&`, `||`, `;`, `&` and newlines. Separators do
 * not count inside quotes, `$(...)`, backticks, `(...)`, `{ ...; }`, `[[ ]]`,
 * arithmetic, heredoc bodies, or compound commands (`if`/`for`/`while`/`case`),
 * so a pipeline, a loop or a heredoc program is one statement each. Empty
 * statements and comments are ignored.
 */
export function countCommands(command) {
  if (typeof command !== 'string') return 0;
  const s = command.replace(/\r\n?/g, '\n');
  const n = s.length;
  const stack = []; // open constructs, innermost last
  const heredocs = []; // heredocs whose body starts after the next newline
  let count = 0;
  let hasContent = false; // the current top-level statement has at least one token
  let cmdPos = true; // the next word is in command position (may be a keyword)
  let inWord = false;
  let word = '';
  let wordPure = true; // the current word has no quoting or expansion
  let wordAtCmdPos = false;
  let afterFunction = false; // just saw the `function` keyword
  let pendingFnBody = false; // just saw `name()` or `function name`
  let i = 0;

  const top = () => stack[stack.length - 1];

  const startWord = () => {
    if (!inWord) {
      inWord = true;
      word = '';
      wordPure = true;
      wordAtCmdPos = cmdPos;
    }
    hasContent = true;
    pendingFnBody = false;
  };
  const taint = () => {
    startWord();
    wordPure = false;
  };

  const separator = () => {
    pendingFnBody = false;
    if (stack.length === 0) {
      if (hasContent) count++;
      hasContent = false;
    }
  };

  // Close the nearest frame of one of `types`, dropping unterminated keyword
  // frames above it. Never crosses a quote, substitution or parenthesis.
  const closeFrame = (types) => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const f = stack[k];
      if (types.has(f.type)) {
        stack.length = k;
        return f;
      }
      if (!KEYWORD_FRAMES.has(f.type)) return null;
    }
    return null;
  };
  const reachable = (types) => {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (types.has(stack[k].type)) return true;
      if (!KEYWORD_FRAMES.has(stack[k].type)) return false;
    }
    return false;
  };

  // `$(...)` and backticks: nested code that is part of the surrounding word.
  const pushCode = (type, arith = false) => {
    stack.push({ type, arith, outerAtCmd: inWord ? wordAtCmdPos : cmdPos });
    hasContent = true;
    pendingFnBody = false;
    inWord = false;
    cmdPos = true;
  };
  const resumeOuterWord = (frame) => {
    inWord = true;
    word = '';
    wordPure = false;
    wordAtCmdPos = frame.outerAtCmd;
    cmdPos = false;
  };

  const endWord = () => {
    if (!inWord) return;
    inWord = false;
    const w = wordPure ? word : null;
    const t = top();
    if (t && t.arith) return;
    if (t && t.type === 'case' && t.inPattern) {
      if (w === 'esac') {
        stack.pop();
        cmdPos = false;
      }
      return;
    }
    if (t && t.type === 'case' && !t.sawIn) {
      if (w === 'in') {
        t.sawIn = true;
        t.inPattern = true;
      }
      return;
    }
    if (t && t.type === 'cond') {
      if (w === ']]') stack.pop();
      cmdPos = false;
      return;
    }
    if (afterFunction) {
      afterFunction = false;
      cmdPos = true;
      pendingFnBody = true;
      return;
    }
    if (!wordAtCmdPos || w === null) {
      cmdPos = false;
      return;
    }
    cmdPos = false;
    switch (w) {
      case 'if':
        stack.push({ type: 'if' });
        cmdPos = true;
        break;
      case 'while':
      case 'until':
        stack.push({ type: 'loop' });
        cmdPos = true;
        break;
      case 'for':
      case 'select':
        stack.push({ type: 'loop' });
        break;
      case 'case':
        stack.push({ type: 'case', sawIn: false, inPattern: false });
        break;
      case 'fi':
        closeFrame(new Set(['if']));
        break;
      case 'done':
        closeFrame(new Set(['loop']));
        break;
      case 'esac':
        closeFrame(new Set(['case']));
        break;
      case '{':
        stack.push({ type: 'brace' });
        cmdPos = true;
        break;
      case '}':
        closeFrame(new Set(['brace']));
        break;
      case '[[':
        stack.push({ type: 'cond' });
        break;
      case 'function':
        afterFunction = true;
        break;
      case 'then':
      case 'else':
      case 'elif':
      case 'do':
      case '!':
      case 'time':
        cmdPos = true;
        break;
      default:
    }
  };

  const closeParen = () => {
    endWord();
    const f = closeFrame(PAREN_FRAMES);
    if (!f) return; // stray ')'
    if (f.type === 'cmdsub') {
      resumeOuterWord(f);
      return;
    }
    // `name()` introduces a function body; `x=()` is an empty array.
    const fnParens = f.fn === true && s.slice(f.start + 1, i).trim() === '';
    cmdPos = fnParens;
    pendingFnBody = fnParens;
  };

  // Handles `$(`, `$((` and `${` at s[i] === '$'. Returns false for a plain `$`.
  const openDollar = () => {
    const d = s[i + 1];
    if (d === '(') {
      if (s[i + 2] === '(') {
        pushCode('cmdsub', true);
        stack.push({ type: 'paren', arith: true });
        i += 3;
      } else {
        pushCode('cmdsub');
        i += 2;
      }
      return true;
    }
    if (d === '{') {
      taint();
      stack.push({ type: 'param' });
      i += 2;
      return true;
    }
    return false;
  };

  const skipSingle = (j) => {
    const e = s.indexOf("'", j + 1);
    return e < 0 ? n : e + 1;
  };
  const skipAnsiC = (j) => {
    for (j += 1; j < n; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === "'") return j + 1;
    }
    return n;
  };

  // `<<` has just been read; j points after it. Registers the delimiter.
  const readHeredocStart = (j) => {
    let strip = false;
    if (s[j] === '-') {
      strip = true;
      j++;
    }
    while (s[j] === ' ' || s[j] === '\t') j++;
    let delim = '';
    let any = false;
    while (j < n) {
      const ch = s[j];
      if (ch === "'") {
        const e = s.indexOf("'", j + 1);
        const end = e < 0 ? n : e;
        delim += s.slice(j + 1, end);
        j = end + 1;
      } else if (ch === '"') {
        for (j += 1; j < n && s[j] !== '"'; j++) {
          if (s[j] === '\\' && j + 1 < n) j++;
          delim += s[j];
        }
        j++;
      } else if (ch === '\\') {
        if (j + 1 < n) delim += s[j + 1];
        j += 2;
      } else if (/[\s;&|<>()]/.test(ch)) {
        break;
      } else {
        delim += ch;
        j++;
      }
      any = true;
    }
    if (any) heredocs.push({ delim, strip });
    return Math.min(j, n);
  };

  // j is the start of the line after a newline; returns the index after the
  // last pending heredoc's terminator line.
  const skipHeredocs = (j) => {
    while (heredocs.length) {
      const { delim, strip } = heredocs.shift();
      for (;;) {
        if (j >= n) {
          heredocs.length = 0;
          return n;
        }
        let e = s.indexOf('\n', j);
        if (e < 0) e = n;
        let line = s.slice(j, e);
        if (strip) line = line.replace(/^\t+/, '');
        j = Math.min(e + 1, n);
        if (line === delim) break;
      }
    }
    return j;
  };

  const paramInsideDoubleQuotes = () => {
    let k = stack.length - 1;
    while (k >= 0 && stack[k].type === 'param') k--;
    return k >= 0 && stack[k].type === 'dq';
  };

  while (i < n) {
    const c = s[i];
    const t = top();

    // Inside "double quotes".
    if (t && t.type === 'dq') {
      if (c === '\\') i += 2;
      else if (c === '"') {
        stack.pop();
        i++;
      } else if (c === '`') {
        pushCode('bt');
        i++;
      } else if (c !== '$' || !openDollar()) i++;
      continue;
    }

    // Inside ${ ... }.
    if (t && t.type === 'param') {
      if (c === '\\') i += 2;
      else if (c === '}') {
        stack.pop();
        i++;
      } else if (c === '"') {
        stack.push({ type: 'dq' });
        i++;
      } else if (c === "'" && !paramInsideDoubleQuotes()) i = skipSingle(i);
      else if (c === '`') {
        pushCode('bt');
        i++;
      } else if (c !== '$' || !openDollar()) i++;
      continue;
    }

    // Inside (( ... )) or $(( ... )): `<<`, `#`, `;` and words mean nothing here.
    if (t && t.arith) {
      if (c === '\\') i += 2;
      else if (c === '(') {
        stack.push({ type: 'paren', arith: true });
        i++;
      } else if (c === ')') {
        closeParen();
        i++;
      } else if (c === '"') {
        stack.push({ type: 'dq' });
        i++;
      } else if (c === "'") i = skipSingle(i);
      else if (c === '`') {
        pushCode('bt');
        i++;
      } else if (c === '\n' && heredocs.length) i = skipHeredocs(i + 1);
      else if (c !== '$' || !openDollar()) i++;
      continue;
    }

    // Shell code.
    switch (c) {
      case ' ':
      case '\t':
        endWord();
        i++;
        continue;
      case '\n':
        endWord();
        i++;
        if (heredocs.length) i = skipHeredocs(i);
        // A function header may be followed by its body on the next line.
        if (pendingFnBody && /^[ \t\n]*[{(]/.test(s.slice(i))) continue;
        separator();
        cmdPos = true;
        continue;
      case ';': {
        endWord();
        const start = i;
        i++;
        while (s[i] === ';' || s[i] === '&') i++; // ;; ;& ;;& end a case arm
        const f = top();
        if (i - start > 1 && f && f.type === 'case' && f.sawIn) f.inPattern = true;
        separator();
        cmdPos = true;
        continue;
      }
      case '&':
        endWord();
        if (s[i + 1] === '>') {
          i += s[i + 2] === '>' ? 3 : 2; // &> and &>> are redirections
          hasContent = true;
          continue;
        }
        i += s[i + 1] === '&' ? 2 : 1;
        separator();
        cmdPos = true;
        continue;
      case '|':
        endWord();
        if (s[i + 1] === '|') {
          i += 2;
          separator();
        } else {
          i += s[i + 1] === '&' ? 2 : 1; // a pipeline stays one statement
        }
        cmdPos = true;
        continue;
      case '<':
        endWord();
        hasContent = true;
        if (s[i + 1] === '<' && s[i + 2] === '<') i += 3; // here-string
        else if (s[i + 1] === '<') i = readHeredocStart(i + 2);
        else i += s[i + 1] === '&' || s[i + 1] === '>' ? 2 : 1;
        continue;
      case '>':
        endWord();
        hasContent = true;
        i++;
        if (s[i] === '>') i++;
        if (s[i] === '&' || s[i] === '|') i++;
        continue;
      case '(': {
        const fn = s[i - 1] !== '=';
        endWord();
        const f = top();
        if (f && f.type === 'case' && f.inPattern) {
          i++; // optional '(' before a case pattern
          continue;
        }
        hasContent = true;
        if (s[i + 1] === '(') {
          stack.push({ type: 'paren', arith: true }, { type: 'paren', arith: true });
          i += 2;
          continue;
        }
        stack.push({ type: 'paren', start: i, fn });
        cmdPos = true;
        i++;
        continue;
      }
      case ')': {
        endWord();
        const f = top();
        if (f && f.type === 'case' && f.inPattern) {
          f.inPattern = false; // end of a case pattern
          cmdPos = true;
        } else {
          closeParen();
        }
        i++;
        continue;
      }
      case '`':
        if (reachable(BACKTICK_FRAME)) {
          endWord();
          resumeOuterWord(closeFrame(BACKTICK_FRAME));
        } else {
          pushCode('bt');
        }
        i++;
        continue;
      case '"':
        taint();
        stack.push({ type: 'dq' });
        i++;
        continue;
      case "'":
        taint();
        i = skipSingle(i);
        continue;
      case '\\':
        if (s[i + 1] !== '\n') taint(); // backslash-newline is a line continuation
        i += 2;
        continue;
      case '$':
        if (s[i + 1] === "'") {
          taint();
          i = skipAnsiC(i + 1);
        } else if (s[i + 1] === '"') {
          i++; // $"..." is a double-quoted string
        } else if (!openDollar()) {
          taint();
          i++;
        }
        continue;
      case '#':
        if (!inWord) {
          while (i < n && s[i] !== '\n') i++; // comment
          continue;
        }
      // falls through: '#' inside a word is an ordinary character
      default:
        startWord();
        word += c;
        i++;
    }
  }
  endWord();
  if (hasContent) count++;
  return count;
}

// ---------------------------------------------------------------------------
// Reading sessions
// ---------------------------------------------------------------------------

class CliError extends Error {}

/** Split strict JSONL: records end with LF, an optional CR before it is dropped. */
export function parseJsonl(text) {
  const records = [];
  let bad = 0;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (let line of text.split('\n')) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
      else bad++;
    } catch {
      bad++;
    }
  }
  return { records, bad };
}

// Record types that only occur in a `--mode json` event stream.
const STREAM_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
]);

const SUM_KEYS = [
  'model_calls',
  'tool_calls',
  'bash_calls',
  'commands',
  'input',
  'output',
  'cache_read',
  'cache_write',
  'total_tokens',
  'cost',
];

const zeroStats = () => Object.fromEntries(SUM_KEYS.map((k) => [k, 0]));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function addUsage(stats, usage) {
  if (!usage || typeof usage !== 'object') return;
  const parts = num(usage.input) + num(usage.output) + num(usage.cacheRead) + num(usage.cacheWrite);
  stats.input += num(usage.input);
  stats.output += num(usage.output);
  stats.cache_read += num(usage.cacheRead);
  stats.cache_write += num(usage.cacheWrite);
  stats.total_tokens += num(usage.totalTokens) > 0 ? usage.totalTokens : parts;
  stats.cost += typeof usage.cost === 'number' ? num(usage.cost) : num(usage.cost?.total);
}

function toMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function stamp(acc, value) {
  const ms = toMs(value);
  if (ms === null) return false;
  if (acc.first === null || ms < acc.first) acc.first = ms;
  if (acc.last === null || ms > acc.last) acc.last = ms;
  return true;
}

const clip = (text, max = 100) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
const oneLine = (text) => text.replace(/\s+/g, ' ').trim();
const firstLine = (text) => (text.split(/\r?\n/).find((line) => line.trim()) ?? '').trim();

function toolArguments(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? value : {};
}

function argSummary(args) {
  for (const key of ['path', 'file_path', 'pattern', 'query', 'url', 'command']) {
    if (typeof args[key] === 'string' && args[key].trim()) return clip(oneLine(args[key]));
  }
  return Object.keys(args).length ? clip(oneLine(JSON.stringify(args))) : '';
}

function addMessage(acc, message, useMessageTime) {
  if (!message || typeof message !== 'object') return;
  if (useMessageTime) stamp(acc, message.timestamp);
  const stats = acc.stats;
  if (message.role === 'toolResult') {
    addUsage(stats, message.usage); // nested model work done by the tool
    return;
  }
  if (message.role !== 'assistant') return;

  stats.model_calls++;
  const call = stats.model_calls;
  const model = [message.provider, message.model].filter((x) => typeof x === 'string' && x).join('/');
  if (model) acc.models.add(model);
  addUsage(stats, message.usage);

  const blocks = Array.isArray(message.content) ? message.content : [];
  const toolCalls = blocks.filter((block) => block && block.type === 'toolCall');
  if (toolCalls.length === 0) {
    const failed = message.stopReason === 'error' || message.stopReason === 'aborted';
    acc.trajectory.push(`${call} ${failed ? message.stopReason : 'answer'}`);
  }
  for (const toolCall of toolCalls) {
    stats.tool_calls++;
    const args = toolArguments(toolCall.arguments);
    const name = typeof toolCall.name === 'string' ? toolCall.name : '?';
    if (name.toLowerCase() === 'bash') {
      const command = typeof args.command === 'string' ? args.command : '';
      const commands = countCommands(command);
      stats.bash_calls++;
      stats.commands += commands;
      acc.trajectory.push(`${call} [${commands}] ${clip(firstLine(command))}`.trimEnd());
    } else {
      acc.trajectory.push(`${call} ${name} ${argSummary(args)}`.trimEnd());
    }
  }
}

/** The path from the last entry of a session file back to its root, oldest first. */
function activeBranch(records) {
  const entries = records.filter((r) => r.type !== 'session');
  const linked = entries.filter((e) => typeof e.id === 'string');
  if (linked.length === 0) return entries; // version 1 sessions are linear
  const byId = new Map(linked.map((e) => [e.id, e]));
  const branch = [];
  const seen = new Set();
  let cur = linked[linked.length - 1];
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    branch.push(cur);
    cur = typeof cur.parentId === 'string' ? byId.get(cur.parentId) : undefined;
  }
  return branch.reverse();
}

/** Summarise the records of one session file or one event stream. */
export function summarize(records) {
  const acc = { stats: zeroStats(), models: new Set(), first: null, last: null, toolMs: null, trajectory: [] };
  const header = records.find((r) => r.type === 'session');
  if (header) stamp(acc, header.timestamp);

  if (records.some((r) => STREAM_EVENTS.has(r.type))) {
    // Event stream: `message_end` carries each complete message exactly once
    // (`turn_end` and `agent_end` repeat them and are ignored).
    for (const r of records) {
      if (r.type === 'message_end') {
        addMessage(acc, r.message, true);
      } else if (r.type === 'tool_execution_end') {
        if (typeof r.durationMs === 'number') acc.toolMs = (acc.toolMs ?? 0) + r.durationMs;
      } else if (r.type === 'entry_appended' && r.entry?.type === 'usage') {
        stamp(acc, r.entry.timestamp);
        addUsage(acc.stats, r.entry.usage);
      } else if (r.type === 'compaction_end') {
        addUsage(acc.stats, r.result?.usage);
      }
    }
    return acc;
  }

  for (const entry of activeBranch(records)) {
    const stamped = stamp(acc, entry.timestamp);
    if (entry.type === 'message') {
      addMessage(acc, entry.message, !stamped);
    } else if (entry.type === 'usage' || entry.type === 'compaction' || entry.type === 'branch_summary') {
      addUsage(acc.stats, entry.usage);
    }
  }
  return acc;
}

// ---------------------------------------------------------------------------
// Files, child sessions
// ---------------------------------------------------------------------------

/** Comparable form of a path: absolute, forward slashes, lower case on Windows. */
function pathKey(p) {
  const key = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readText(p, what) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (error) {
    throw new CliError(`cannot read ${what} ${p}: ${error.code ?? 'error'}`);
  }
}

function sessionFromText(text, name, key, warn) {
  const { records, bad } = parseJsonl(text);
  if (!records.some((r) => typeof r.type === 'string')) return null;
  if (bad) warn(`warning: ${name}: skipped ${bad} malformed line${bad === 1 ? '' : 's'}`);
  return { name, key, ...summarize(records) };
}

function findChildrenFile(sessionPath) {
  let dir = path.dirname(path.resolve(sessionPath));
  for (;;) {
    const candidate = path.join(dir, '.onetool', 'children.jsonl');
    if (isFile(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // pi keeps session files outside the project. The session header records the
  // working directory, which is where the harness writes `.onetool/`.
  try {
    const header = JSON.parse(fs.readFileSync(sessionPath, 'utf8').split('\n', 1)[0]);
    if (header && typeof header.cwd === 'string') {
      const candidate = path.join(header.cwd, '.onetool', 'children.jsonl');
      if (isFile(candidate)) return candidate;
    }
  } catch {
    // not a readable session header; no links to find
  }
  return null;
}

// A path written in a children file may be absolute, or relative to the file,
// to the directory holding `.onetool/`, or to the working directory.
function candidatePaths(raw, bases) {
  const forms = raw.includes('\\') ? [raw, raw.replace(/\\/g, '/')] : [raw];
  const out = [];
  for (const form of forms) {
    for (const base of bases) {
      const resolved = path.resolve(base, form);
      if (!out.includes(resolved)) out.push(resolved);
    }
  }
  return out;
}

function loadLinks(file) {
  const dir = path.dirname(path.resolve(file));
  const bases = [dir];
  if (path.basename(dir).toLowerCase() === '.onetool') bases.push(path.dirname(dir));
  bases.push(process.cwd());
  const links = [];
  for (const record of parseJsonl(readText(file, 'children file')).records) {
    if (typeof record.parent !== 'string' || typeof record.child !== 'string') continue;
    links.push({
      parentKeys: new Set(candidatePaths(record.parent, bases).map(pathKey)),
      child: record.child,
      childPaths: candidatePaths(record.child, bases),
    });
  }
  return links;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const round = (value, digits) => Number(value.toFixed(digits));

function makeRow(name, stats, models, wallMs, children, price) {
  const cacheBase = stats.input + stats.cache_read + stats.cache_write;
  const row = {
    session: name,
    model: models.size === 0 ? '-' : models.size === 1 ? [...models][0] : 'mixed',
    model_calls: stats.model_calls,
    tool_calls: stats.tool_calls,
    bash_calls: stats.bash_calls,
    commands: stats.commands,
    cmds_per_call: stats.bash_calls ? round(stats.commands / stats.bash_calls, 1) : null,
    input: stats.input,
    output: stats.output,
    cache_read: stats.cache_read,
    cache_write: stats.cache_write,
    total_tokens: stats.total_tokens,
    cache_hit: cacheBase ? round((100 * stats.cache_read) / cacheBase, 1) : null,
    cost: round(stats.cost, 6),
  };
  if (price) {
    const [pIn, pOut, pRead, pWrite] = price;
    const usd = stats.input * pIn + stats.output * pOut + stats.cache_read * pRead + stats.cache_write * pWrite;
    row.shadow_cost = round(usd / 1e6, 6);
  }
  row.wall_s = wallMs === null ? null : round(wallMs / 1000, 1);
  row.children = children;
  return row;
}

const TEXT_COLUMNS = new Set(['session', 'model']);

function formatCell(key, value) {
  if (value === null || value === undefined) return '-';
  if (key === 'cmds_per_call' || key === 'wall_s') return value.toFixed(1);
  if (key === 'cache_hit') return `${value.toFixed(1)}%`;
  if (key === 'cost' || key === 'shadow_cost') return value.toFixed(4);
  return String(value);
}

function renderTable(rows, columns) {
  const cells = [columns, ...rows.map((row) => columns.map((key) => formatCell(key, row[key])))];
  const widths = columns.map((_, c) => Math.max(...cells.map((line) => line[c].length)));
  return cells
    .map((line) =>
      line
        .map((cell, c) => (TEXT_COLUMNS.has(columns[c]) ? cell.padEnd(widths[c]) : cell.padStart(widths[c])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { inputs: [], json: false, trajectory: false, children: null, price: null, help: false };
  const valueOf = (flag, arg, k) => {
    if (arg.startsWith(`${flag}=`)) return [arg.slice(flag.length + 1), k];
    if (k + 1 >= argv.length) throw new CliError(`${flag} needs a value`);
    return [argv[k + 1], k + 1];
  };
  for (let k = 0; k < argv.length; k++) {
    const arg = argv[k];
    if (arg === '--json') opts.json = true;
    else if (arg === '--trajectory') opts.trajectory = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--children' || arg.startsWith('--children=')) {
      [opts.children, k] = valueOf('--children', arg, k);
    } else if (arg === '--price' || arg.startsWith('--price=')) {
      let text;
      [text, k] = valueOf('--price', arg, k);
      const price = text.split(',').map((part) => (part.trim() === '' ? NaN : Number(part)));
      if (price.length !== 4 || price.some((p) => !Number.isFinite(p) || p < 0)) {
        throw new CliError('--price needs four numbers: in,out,cacheRead,cacheWrite (USD per million tokens)');
      }
      opts.price = price;
    } else if (arg !== '-' && arg.startsWith('-')) {
      throw new CliError(`unknown option ${arg}`);
    } else {
      opts.inputs.push(arg);
    }
  }
  return opts;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function run(argv) {
  const opts = parseArgs(argv);
  if (opts.help) return `${USAGE}\n`;
  if (opts.inputs.length === 0) throw new CliError(`no session given; ${USAGE_LINE}`);

  const warn = (message) => process.stderr.write(`trace-summary: ${message}\n`);
  const cache = new Map(); // pathKey -> session, or null when the file is not a pi file
  const loadFile = (file) => {
    const key = pathKey(file);
    if (!cache.has(key)) cache.set(key, sessionFromText(readText(file, 'session'), path.basename(file), key, warn));
    return cache.get(key);
  };

  // Collect the sessions named on the command line, in order, once each.
  const sessions = [];
  const listed = new Set();
  let firstFile = null;
  let stdinUsed = false;
  for (const input of opts.inputs) {
    if (input === '-') {
      if (stdinUsed) throw new CliError('stdin (-) given more than once');
      stdinUsed = true;
      const session = sessionFromText(await readStdin(), '<stdin>', null, warn);
      if (!session) throw new CliError('stdin is not a pi session or event stream');
      sessions.push(session);
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(input);
    } catch (error) {
      throw new CliError(`cannot read ${input}: ${error.code ?? 'error'}`);
    }
    let files;
    if (stat.isDirectory()) {
      try {
        files = fs
          .readdirSync(input, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl'))
          .map((entry) => path.join(input, entry.name))
          .sort();
      } catch (error) {
        throw new CliError(`cannot read ${input}: ${error.code ?? 'error'}`);
      }
    } else {
      files = [input];
    }
    for (const file of files) {
      const session = loadFile(file);
      if (!session) {
        // In a directory, JSONL files that are not pi sessions are skipped.
        if (stat.isDirectory()) continue;
        throw new CliError(`${input} is not a pi session or event stream`);
      }
      firstFile ??= file;
      if (listed.has(session.key)) continue;
      listed.add(session.key);
      sessions.push(session);
    }
  }
  if (sessions.length === 0) throw new CliError('no pi sessions found');

  // Child sessions.
  const childrenFile = opts.children ?? (firstFile ? findChildrenFile(firstFile) : null);
  const links = childrenFile ? loadLinks(childrenFile) : [];
  // A link is written when a child starts, but pi only creates the session
  // file once the child has a model response. A child without a file used no
  // tokens, so it is skipped with a warning instead of failing the run.
  const skipped = new Set();
  const resolveChild = (link) => {
    const file = link.childPaths.find(isFile);
    const session = file ? loadFile(file) : null;
    if (!session && !skipped.has(link.child)) {
      skipped.add(link.child);
      warn(`warning: child session ${file ? 'has no pi records' : 'not found'}, skipped: ${link.child}`);
    }
    return session;
  };
  const descendantsOf = (rootKey) => {
    const seen = new Set([rootKey]); // also guards against cycles
    const found = [];
    const queue = [rootKey];
    while (queue.length) {
      const key = queue.shift();
      for (const link of links) {
        if (!link.parentKeys.has(key)) continue;
        const child = resolveChild(link);
        if (!child || seen.has(child.key)) continue;
        seen.add(child.key);
        found.push(child);
        queue.push(child.key);
      }
    }
    return found;
  };

  const combine = (members) => {
    const stats = zeroStats();
    const models = new Set();
    for (const member of members) {
      for (const key of SUM_KEYS) stats[key] += member.stats[key];
      for (const model of member.models) models.add(model);
    }
    return { stats, models };
  };
  const wallOf = (session) => (session.first === null ? null : session.last - session.first);

  const rolledIn = new Map(); // key -> child session, over all rows
  const rows = sessions.map((session) => {
    const children = session.key ? descendantsOf(session.key) : [];
    for (const child of children) rolledIn.set(child.key, child);
    const { stats, models } = combine([session, ...children]);
    const row = makeRow(session.name, stats, models, wallOf(session), children.length, opts.price);
    // Only the event stream reports how long each tool ran.
    row.tool_s = session.toolMs === null ? null : round(session.toolMs / 1000, 1);
    if (opts.trajectory) row.trajectory = session.trajectory;
    return row;
  });

  if (opts.json) return `${JSON.stringify(rows, null, 2)}\n`;

  const columns = Object.keys(rows[0]).filter((key) => key !== 'tool_s' && key !== 'trajectory');
  const tableRows = [...rows];
  if (rows.length > 1) {
    // Every session counts once, even when it is both a row and somebody's child.
    const unique = new Map(rolledIn);
    const unkeyed = [];
    for (const session of sessions) {
      if (session.key) unique.set(session.key, session);
      else unkeyed.push(session);
    }
    const { stats, models } = combine([...unique.values(), ...unkeyed]);
    // A child's wall time lies inside its parent's, so only top-level rows add up.
    const walls = sessions.filter((s) => !rolledIn.has(s.key)).map(wallOf).filter((ms) => ms !== null);
    const wall = walls.length ? walls.reduce((a, b) => a + b, 0) : null;
    tableRows.push(makeRow('TOTAL', stats, models, wall, rolledIn.size, opts.price));
  }
  let out = `${renderTable(tableRows, columns)}\n`;
  if (opts.trajectory) {
    for (const row of rows) out += `\n# ${row.session}\n${row.trajectory.map((line) => `${line}\n`).join('')}`;
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    process.stdout.write(await run(argv));
    return 0;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    process.stderr.write(`trace-summary: ${error.message}\n`);
    return 2;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return pathKey(fs.realpathSync(process.argv[1])) === pathKey(fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await main();
}
