// Tests for tools/trace-summary.mjs. Run: node --test test/trace-summary.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { countCommands } from '../tools/trace-summary.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(here, '..', 'tools', 'trace-summary.mjs');
const sample = path.join(here, 'fixtures', 'session-sample.jsonl');
const child = path.join(here, 'fixtures', 'session-child.jsonl');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-summary-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// An empty children file keeps the runs independent of any
// .onetool/children.jsonl that happens to exist above this checkout.
const noChildren = path.join(tmpRoot, 'no-children.jsonl');
fs.writeFileSync(noChildren, '');

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', ...options });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function runJson(args, options) {
  const result = run([...args, '--json'], options);
  assert.equal(result.code, 0, result.err);
  return JSON.parse(result.out);
}

const KEYS = [
  'session',
  'model',
  'model_calls',
  'tool_calls',
  'bash_calls',
  'commands',
  'cmds_per_call',
  'input',
  'output',
  'cache_read',
  'cache_write',
  'total_tokens',
  'cache_hit',
  'cost',
  'wall_s',
  'children',
];

// The active branch of session-sample.jsonl: four assistant messages, one
// branch_summary with usage and one cache_warm usage entry. The abandoned
// branch (ids dead000x: 12996 + 7777 tokens, a gpt-4o call) is not in here.
const SAMPLE = {
  session: 'session-sample.jsonl',
  model: 'example/model-a',
  model_calls: 4,
  tool_calls: 4,
  bash_calls: 3,
  commands: 6,
  cmds_per_call: 2,
  input: 2250,
  output: 430,
  cache_read: 18300,
  cache_write: 3300,
  total_tokens: 24280,
  cache_hit: 76.7,
  cost: 0.0305,
  wall_s: 62,
  children: 0,
  tool_s: null,
};

test('countCommands: reference cases', () => {
  assert.equal(countCommands(`rg "x" -n && find . -maxdepth 4 -not -path '*/.*'`), 2);
  assert.equal(countCommands('pytest && ruff check && pyright'), 3);
  assert.equal(countCommands('cat a.py b.py c.py'), 1);
  assert.equal(countCommands('echo "a && b; c"'), 1);
  assert.equal(countCommands('for f in *.py; do wc -l "$f"; done'), 1);
  assert.equal(countCommands('git status | head -5'), 1);

  const python = [
    'import os; import sys',
    'x = "a && b; c" if os.sep == "/" else \'d || e\'',
    "# don't stop here; EOF && more",
    '  EOF',
    ...Array.from({ length: 16 }, (_, k) => `print("line ${k}; still && python", 'it; is || fine')`),
  ];
  assert.equal(python.length, 20);
  const script = ["python3 - <<'EOF'", ...python, 'EOF', 'git diff && ruff check && pyright && pytest'].join('\n');
  assert.equal(countCommands(script), 5);
});

test('countCommands: quoting, nesting, heredocs and compound commands', () => {
  const cases = [
    ['', 0],
    ['  \n\n', 0],
    ['# just a comment', 0],
    ['set -e\nset -o pipefail\nmake', 3],
    ['set -euo pipefail; cd src && ls', 3],
    ['a || b', 2],
    ['sleep 1 & wait', 2],
    ['ls\r\npwd\r\n', 2],
    ['ls # trailing; comment && more\n# full line\npwd', 2],
    ['docker run \\\n  --rm img && echo ok', 2],
    ['echo "$(date; hostname)" && ls', 2],
    ['x=$(a; b); echo `c; d`', 2],
    ['echo ${x:-a;b}; ls', 2],
    ["echo $'it\\'s; ok'; ls", 2],
    ['echo $((1 << 2)); ls', 2],
    ['(cd src; make) && echo ok', 2],
    ['{ echo a; echo b; } > out.txt', 1],
    ['f() { echo a; echo b; }; f', 2],
    ['if [ -f a ]; then echo a; else echo b; fi; ls', 2],
    ['while read -r l; do echo "$l"; done < f && echo done', 2],
    ['case "$1" in\n  a) echo a ;;\n  b|c) echo b; echo c ;;\n  *) exit 1 ;;\nesac\necho after', 2],
    ['[[ -f a && -f b ]] && echo yes', 2],
    ['echo for; echo if; ls', 3],
    ['make 2>&1 | tail -5', 1],
    ['make &> log.txt; echo $?', 2],
    ['find . -name "*.py" -exec grep -l foo {} \\; | sort', 1],
    ['cat <<EOF\na; b && c\nEOF', 1],
    ['cat <<"EOF" | wc -l\nx; y\nEOF\necho z', 2],
    ['cat <<-EOF\n\tbody; here\n\tEOF\nls', 2],
    ['cat <<< "a; b"; ls', 2],
  ];
  for (const [command, expected] of cases) {
    assert.equal(countCommands(command), expected, JSON.stringify(command));
  }
  assert.equal(countCommands(undefined), 0);
});

test('fixture session: exact numbers and --json shape', () => {
  const rows = runJson([sample, '--children', noChildren]);
  assert.deepEqual(rows, [SAMPLE]);
  assert.deepEqual(Object.keys(rows[0]), [...KEYS, 'tool_s']);

  // --price adds shadow_cost: (2250*3 + 430*15 + 18300*0.3 + 3300*3.75) / 1e6
  const [priced] = runJson([sample, '--children', noChildren, '--price', '3,15,0.3,3.75']);
  assert.equal(priced.shadow_cost, 0.031065);
  assert.deepEqual(Object.keys(priced), [...KEYS.slice(0, 14), 'shadow_cost', 'wall_s', 'children', 'tool_s']);
});

test('default output is one aligned table row per session', () => {
  const { code, out } = run([sample, '--children', noChildren]);
  assert.equal(code, 0);
  const lines = out.trimEnd().split('\n');
  assert.equal(lines.length, 2); // header and one row; no totals row for a single session
  assert.deepEqual(lines[0].split(/\s+/), KEYS);
  assert.deepEqual(lines[1].split(/\s+/), [
    'session-sample.jsonl',
    'example/model-a',
    '4',
    '4',
    '3',
    '6',
    '2.0',
    '2250',
    '430',
    '18300',
    '3300',
    '24280',
    '76.7%',
    '0.0305',
    '62.0',
    '0',
  ]);
  assert.equal(lines[0].length, lines[1].length);
});

test('--trajectory lists every model call', () => {
  const { code, out } = run([sample, '--trajectory', '--children', noChildren]);
  assert.equal(code, 0);
  const [, trajectory] = out.split('\n# session-sample.jsonl\n');
  assert.deepEqual(trajectory.trimEnd().split('\n'), [
    `1 [2] rg "def main" -n src && find . -maxdepth 2 -name '*.py'`,
    '2 read src/app.py',
    '2 [1] cat tests/test_app.py',
    "3 [3] python3 - <<'EOF'",
    '4 answer',
  ]);
});

test('--children rolls a child session into its parent', () => {
  // The parent path is written differently from the argument: other separators
  // everywhere, other case on Windows. The child path is relative to the file.
  const parentPath =
    process.platform === 'win32' ? sample.replace(/\\/g, '/').toUpperCase() : sample.replace(/\//g, '\\');
  const dir = path.join(tmpRoot, 'explicit');
  fs.mkdirSync(dir);
  fs.copyFileSync(child, path.join(dir, 'kid.jsonl'));
  const links = path.join(dir, 'links.jsonl');
  fs.writeFileSync(links, `${JSON.stringify({ parent: parentPath, child: 'kid.jsonl' })}\n`);

  const rows = runJson([sample, '--children', links]);
  assert.deepEqual(rows, [
    {
      ...SAMPLE,
      model: 'mixed',
      model_calls: 6,
      tool_calls: 5,
      bash_calls: 4,
      commands: 10,
      cmds_per_call: 2.5,
      input: 2700,
      output: 480,
      cache_read: 19300,
      cache_write: 4100,
      total_tokens: 26580,
      cache_hit: 73.9,
      cost: 0.0355,
      children: 1,
    },
  ]);

  // A link to a child whose session file was never written is skipped, loudly.
  const missing = path.join(dir, 'missing.jsonl');
  fs.writeFileSync(missing, `${JSON.stringify({ parent: sample, child: 'gone.jsonl' })}\n`);
  const result = run([sample, '--json', '--children', missing]);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), [SAMPLE]);
  assert.match(result.err, /^trace-summary: warning: child session not found, skipped: gone\.jsonl\n$/);
});

test('.onetool/children.jsonl is found automatically; children roll up recursively', () => {
  const dir = path.join(tmpRoot, 'auto');
  fs.mkdirSync(path.join(dir, '.onetool'), { recursive: true });
  fs.copyFileSync(sample, path.join(dir, 'a-parent.jsonl'));
  fs.copyFileSync(child, path.join(dir, 'b-child.jsonl'));
  fs.copyFileSync(child, path.join(dir, 'c-grandchild.jsonl'));
  fs.writeFileSync(path.join(dir, 'notes.jsonl'), '{"not":"a session"}\n');
  fs.writeFileSync(
    path.join(dir, '.onetool', 'children.jsonl'),
    [
      { parent: 'a-parent.jsonl', child: 'b-child.jsonl' },
      { parent: 'a-parent.jsonl', child: 'b-child.jsonl' }, // a repeated link counts once
      { parent: path.join(dir, 'b-child.jsonl'), child: path.join(dir, 'c-grandchild.jsonl'), at: '2026-01-05T10:00:41.000Z' },
    ]
      .map((link) => `${JSON.stringify(link)}\n`)
      .join(''),
  );

  // Only the parent is named: one row, both descendants counted in it.
  const rows = runJson([path.join(dir, 'a-parent.jsonl')]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children, 2);
  assert.equal(rows[0].total_tokens, 24280 + 2300 + 2300);
  assert.equal(rows[0].model_calls, 4 + 2 + 2);
  assert.equal(rows[0].wall_s, 62);

  // The whole directory: every session is a row (notes.jsonl is not a session),
  // and the totals row counts each session once.
  const { code, out } = run([dir]);
  assert.equal(code, 0);
  const table = out.trimEnd().split('\n').map((line) => line.split(/\s+/));
  const column = (name) => KEYS.indexOf(name);
  assert.deepEqual(
    table.map((cells) => [cells[0], cells[column('total_tokens')], cells[column('wall_s')], cells[column('children')]]),
    [
      ['session', 'total_tokens', 'wall_s', 'children'],
      ['a-parent.jsonl', '28880', '62.0', '2'],
      ['b-child.jsonl', '4600', '3.0', '1'],
      ['c-grandchild.jsonl', '2300', '3.0', '0'],
      ['TOTAL', '28880', '62.0', '2'],
    ],
  );

  // A cycle in the links must not hang or count anything twice.
  fs.appendFileSync(
    path.join(dir, '.onetool', 'children.jsonl'),
    `${JSON.stringify({ parent: 'c-grandchild.jsonl', child: 'a-parent.jsonl' })}\n`,
  );
  const [looped] = runJson([path.join(dir, 'a-parent.jsonl')]);
  assert.equal(looped.children, 2);
  assert.equal(looped.total_tokens, 28880);
});

test('stdin: a --mode json event stream', () => {
  const t0 = Date.parse('2026-01-05T12:00:00.000Z');
  const usage = (input, output, cacheRead, cacheWrite, total) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });
  const assistant = { api: 'example-api', provider: 'example', model: 'model-a' };
  const longCommand = `grep -rn "TODO" ${'src/some/deeply/nested/directory '.repeat(5)}&& git status`;
  const user = { role: 'user', content: 'List the TODOs', timestamp: t0 + 500 };
  const call1 = {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: longCommand } },
      { type: 'toolCall', id: 'call_2', name: 'summarize', arguments: { topic: 'todos' } },
    ],
    ...assistant,
    usage: usage(1000, 50, 0, 2000, 0.01),
    stopReason: 'toolUse',
    timestamp: t0 + 2000,
  };
  const text = (value) => [{ type: 'text', text: value }];
  const result1 = { role: 'toolResult', toolCallId: 'call_1', toolName: 'bash', content: text('ok'), isError: false, timestamp: t0 + 4000 };
  const result2 = {
    role: 'toolResult',
    toolCallId: 'call_2',
    toolName: 'summarize',
    content: text('3 TODOs'),
    usage: usage(20, 5, 0, 0, 0.0001), // nested model work done by the tool
    isError: false,
    timestamp: t0 + 6000,
  };
  const call2 = {
    role: 'assistant',
    content: text('Done.'),
    ...assistant,
    usage: usage(100, 20, 3000, 0, 0.002),
    stopReason: 'stop',
    timestamp: t0 + 9500,
  };
  const events = [
    { type: 'session', version: 3, id: '33333333-3333-4333-8333-333333333333', timestamp: '2026-01-05T12:00:00.000Z', cwd: '/work/repo' },
    { type: 'agent_start' },
    { type: 'turn_start' },
    { type: 'message_start', message: user },
    { type: 'message_end', message: user },
    { type: 'message_start', message: { ...call1, content: [], stopReason: 'pending' } },
    { type: 'message_update', usage: call1.usage, assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: call1.content[0] } },
    { type: 'message_end', message: call1 },
    { type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: longCommand } },
    { type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: text('ok') }, isError: false, durationMs: 1500 },
    { type: 'tool_execution_end', toolCallId: 'call_2', toolName: 'summarize', result: { content: text('3 TODOs') }, isError: false, durationMs: 700 },
    { type: 'message_end', message: result1 },
    { type: 'message_end', message: result2 },
    { type: 'turn_end', message: call1, toolResults: [result1, result2] },
    { type: 'turn_start' },
    { type: 'message_end', message: call2 },
    { type: 'turn_end', message: call2, toolResults: [] },
    { type: 'agent_end', messages: [user, call1, result1, result2, call2], willRetry: false },
    { type: 'agent_settled', aborted: false },
  ];
  const input = events.map((event) => `${JSON.stringify(event)}\r\n`).join('');

  const [row] = runJson(['-', '--trajectory'], { input });
  const { trajectory, ...numbers } = row;
  assert.deepEqual(numbers, {
    session: '<stdin>',
    model: 'example/model-a',
    model_calls: 2,
    tool_calls: 2,
    bash_calls: 1,
    commands: 2,
    cmds_per_call: 2,
    input: 1120,
    output: 75,
    cache_read: 3000,
    cache_write: 2000,
    total_tokens: 6195,
    cache_hit: 49,
    cost: 0.0121,
    wall_s: 9.5,
    children: 0,
    tool_s: 2.2,
  });
  assert.equal(trajectory.length, 3);
  assert.equal(trajectory[0], `1 [2] ${longCommand.slice(0, 97)}...`);
  assert.equal(trajectory[1], '1 summarize {"topic":"todos"}');
  assert.equal(trajectory[2], '2 answer');
});

test('bad usage and unreadable input exit with 2 and one line on stderr', () => {
  const garbage = path.join(tmpRoot, 'garbage.jsonl');
  fs.writeFileSync(garbage, 'this is not JSON\n');
  const failures = [
    [],
    [path.join(tmpRoot, 'does-not-exist.jsonl')],
    [garbage],
    [sample, '--bogus'],
    [sample, '--price', '1,2,3'],
    [sample, '--children', path.join(tmpRoot, 'does-not-exist.jsonl')],
  ];
  for (const args of failures) {
    const { code, out, err } = run(args);
    assert.equal(code, 2, JSON.stringify(args));
    assert.equal(out, '');
    assert.equal(err.trimEnd().split('\n').length, 1, err);
  }
});
