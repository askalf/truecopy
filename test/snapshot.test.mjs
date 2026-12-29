import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { captureServer, buildManifest, stopTreeCommand, KEY_WITHIN_REACH } from '../src/snapshot.mjs';
import { manifestSkill, skillHash, loadSkill } from '../src/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(here, '..', 'support', '_stub-mcp-live.mjs');
const WRAPPER = path.join(here, '..', 'support', '_stub-mcp-wrapper.mjs');
const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truecopy-snapshot-'));
const TOOLS = [
  { name: 'read_file', description: 'Read a file.', inputSchema: { type: 'object' } },
  { name: 'list_dir', description: 'List a directory.', inputSchema: { type: 'object' } },
  { name: 'stat', description: 'Stat a path.', inputSchema: { type: 'object' } },
];
let n = 0;
// A stub server whose surface is `state`. → the args that launch it.
function stub(state) {
  const file = path.join(baseDir, `state-${n++}.json`);
  fs.writeFileSync(file, JSON.stringify(state));
  return [STUB, file];
}
const capture = (state, extra = {}) => captureServer({ command: process.execPath, args: stub(state), timeoutMs: 15_000, ...extra });

test('captureServer reads the instructions and every tool of a live server', async () => {
  const c = await capture({ instructions: 'Read before you list.', tools: TOOLS });
  assert.equal(c.instructions, 'Read before you list.');
  assert.deepEqual(c.tools, TOOLS);
  assert.equal(c.serverInfo.name, 'stub');
  assert.equal(typeof c.protocolVersion, 'string');
});

test('captureServer follows nextCursor until the list ends', async () => {
  const c = await capture({ tools: TOOLS, pageSize: 1 });
  assert.deepEqual(c.tools.map((t) => t.name), ['read_file', 'list_dir', 'stat']);
});

test('captureServer ignores log lines on stdout and answers a ping from the server', async () => {
  const c = await capture({ tools: TOOLS, noise: true, ping: true });
  assert.equal(c.tools.length, 3);
});

test('captureServer: a server that declares no tools capability has none, and is not asked', async () => {
  const c = await capture({ noToolsCapability: true, tools: TOOLS });
  assert.deepEqual(c.tools, []);
  assert.equal(c.instructions, null);
});

test('captureServer fails on a server that exits early, with its stderr in the message', async () => {
  await assert.rejects(capture({ exitOnStart: true }), /exited \(code 3\) before it listed its tools.*MISSING_API_KEY/s);
});

test('captureServer fails on a command that cannot be started', async () => {
  await assert.rejects(captureServer({ command: path.join(baseDir, 'no-such-binary'), timeoutMs: 5000 }), /could not start/);
  await assert.rejects(captureServer({}), /no server command/);
});

test('captureServer gives up on a server that never answers', async () => {
  await assert.rejects(capture({ silent: true }, { timeoutMs: 400 }), /did not list its tools within/);
});

test('captureServer reports a refused initialize or tools/list', async () => {
  await assert.rejects(capture({ initError: 'bad client' }), /refused initialize: bad client/);
  await assert.rejects(capture({ listError: 'no tools for you' }), /refused tools\/list: no tools for you/);
});

test('captureServer survives an error whose message is not text', async () => {
  // String() of an object with a `toString` member of its own throws; from a
  // 'line' handler that would take the whole process down.
  await assert.rejects(capture({ listError: { toString: 1 } }), /refused tools\/list: \{"code":-32603,"message":\{"toString":1\}\}/);
  await assert.rejects(capture({ initError: ['not', 'text'] }), /refused initialize: /);
  // and a tool whose name is such an object still sorts
  const odd = { name: { toString: 1 }, description: 'x' };
  const m = buildManifest({ name: 's', capture: { tools: [TOOLS[0], odd, TOOLS[1]], instructions: null } });
  assert.equal(m.tools.length, 3);
});

test('captureServer starts no server while this process holds the signing key', async () => {
  const seen = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const before = process.env.CANON_SIGNING_KEY;
  // Held by this process, as `add --mcp --sign` in CI would have it. Leaving it
  // out of what the server is handed is not enough: a server can read the
  // environment of the process that started it.
  for (const name of ['CANON_SIGNING_KEY', 'canon_signing_key']) {
    process.env[name] = 'the-private-key';
    try {
      const a = path.join(baseDir, `env-${name}.json`), pidFile = path.join(baseDir, `pid-${name}`);
      await assert.rejects(capture({ tools: TOOLS, envFile: a, pidFile }), (e) => e.message === KEY_WITHIN_REACH);
      assert.equal(fs.existsSync(a) || fs.existsSync(pidFile), false, 'nothing was started');
    } finally { delete process.env[name]; }
  }
  assert.match(KEY_WITHIN_REACH, /^CANON_SIGNING_KEY is set in this environment, and a server started from here could read it there/);
  try {
    // a config cannot hand a server the variable either, in any letter case
    const b = path.join(baseDir, 'env-b.json');
    await capture({ tools: TOOLS, envFile: b }, { env: { CANON_SIGNING_KEY: 'from-config', canon_signing_key: 'lower', OTHER: 'kept' } });
    assert.ok(!Object.keys(seen(b)).some((k) => k.toUpperCase() === 'CANON_SIGNING_KEY'));
    assert.equal(seen(b).OTHER, 'kept', 'the rest of the env still reaches the server');
  } finally {
    if (before !== undefined) process.env.CANON_SIGNING_KEY = before;
  }
});

test('captureServer stops the server behind a launcher that exits first', { skip: process.platform === 'win32' }, async () => {
  // `npx <server>` is a wrapper: the process that was spawned is not the server.
  // This one exits on the first signal and leaves a server that ignores both
  // SIGTERM and its stdin closing.
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pidFile = path.join(baseDir, 'behind-wrapper.pid');
  const r = await captureServer({ command: process.execPath, args: [WRAPPER, ...stub({ tools: TOOLS, pidFile, stubborn: true }).slice(1)], timeoutMs: 15_000 });
  assert.equal(r.tools.length, 3);
  assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the server the wrapper started is gone when the capture resolves');
});

test('a server tree is stopped by Windows\' own taskkill, without the signing key', () => {
  // A bare `taskkill` is looked up in the current directory first: the checkout.
  const stop = stopTreeCommand(4242, { SystemRoot: 'D:\\WinNT', PATH: '.' });
  assert.equal(stop.file, 'D:\\WinNT\\System32\\taskkill.exe');
  assert.deepEqual(stop.args, ['/pid', '4242', '/T', '/F']);
  assert.equal(stopTreeCommand(1, { windir: 'C:\\Windows' }).file, 'C:\\Windows\\System32\\taskkill.exe');
  // a value that is no absolute path is not followed
  for (const env of [{}, { SystemRoot: '.' }, { SystemRoot: 'Windows' }, { SystemRoot: '' }]) {
    assert.equal(stopTreeCommand(1, env).file, 'C:\\Windows\\System32\\taskkill.exe');
  }
  process.env.CANON_SIGNING_KEY = 'not a key';
  try {
    const { env } = stopTreeCommand(1).options;
    assert.equal(Object.keys(env).some((k) => /SIGNING_KEY/i.test(k)), false, 'the signing key is not handed on');
    assert.equal(env.PATH ?? env.Path, process.env.PATH ?? process.env.Path);
  } finally { delete process.env.CANON_SIGNING_KEY; }
});

test('a taskkill in the directory the capture runs in is not what stops the server', { skip: process.platform !== 'win32' }, () => {
  // The capture runs from a directory that holds its own `taskkill.exe` (a copy
  // of node, which exits at once when handed taskkill's arguments). Were that
  // the program that ran, the stubborn server would still be alive.
  const dir = fs.mkdtempSync(path.join(baseDir, 'planted-'));
  fs.copyFileSync(process.execPath, path.join(dir, 'taskkill.exe'));
  const pidFile = path.join(dir, 'server.pid');
  const call = { command: process.execPath, args: stub({ tools: TOOLS, pidFile, stubborn: true }), timeoutMs: 15_000 };
  // the module and the call go in as arguments, so the script itself is fixed text
  const script = 'import(process.argv[1]).then((m) => m.captureServer(JSON.parse(process.argv[2]))).then((r) => console.log(r.tools.length))';
  const module = pathToFileURL(path.join(here, '..', 'src', 'snapshot.mjs')).href;
  const r = spawnSync(process.execPath, ['-e', script, module, JSON.stringify(call)], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.stdout.trim(), '3', r.stderr);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the real taskkill ran');
});

test('captureServer refuses instructions that are not a string, as the gate does', async () => {
  for (const bad of [['an', 'array'], { text: 'x' }, 42]) {
    await assert.rejects(capture({ instructions: bad, tools: TOOLS }), /instructions are not a string/);
  }
});

test('captureServer does not leave a server running, even one that ignores a polite stop', async () => {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const pid = (file) => Number(fs.readFileSync(file, 'utf8'));
  // the ordinary case: stdin closes, the server exits, and the promise waited for that
  const polite = path.join(baseDir, 'polite.pid');
  await capture({ tools: TOOLS, pidFile: polite });
  assert.equal(alive(pid(polite)), false, 'the server is gone when the capture resolves');
  // ignores SIGTERM and stdin EOF: stopped by force after the grace period
  const stubborn = path.join(baseDir, 'stubborn.pid');
  await capture({ tools: TOOLS, pidFile: stubborn, stubborn: true });
  assert.equal(alive(pid(stubborn)), false, 'a stubborn server is killed, not left behind');
  // and after a failed capture too. The server has to write its pid file before
  // the time limit stops it, and on a busy machine that can take over 400ms.
  const silent = path.join(baseDir, 'silent.pid');
  await assert.rejects(capture({ silent: true, stubborn: true, pidFile: silent }, { timeoutMs: 5000 }), /within 5s/);
  assert.equal(alive(pid(silent)), false);
});

test('captureServer refuses a tool that is not an object, and a list that never ends', async () => {
  await assert.rejects(capture({ tools: [TOOLS[0], null] }), /a tool that is not an object/);
  await assert.rejects(capture({ tools: [TOOLS[0], 'exec'] }), /a tool that is not an object/);
  await assert.rejects(capture({ tools: [TOOLS[0]], endless: true }), /paged tools\/list past 200 pages/);
});

test('buildManifest sorts tools by name, so listing order is not identity', async () => {
  const a = buildManifest({ name: 'fs', capture: { tools: TOOLS, instructions: 'x' } });
  const b = buildManifest({ name: 'fs', capture: { tools: [...TOOLS].reverse(), instructions: 'x' } });
  assert.deepEqual(a.tools.map((t) => t.name), ['list_dir', 'read_file', 'stat']);
  assert.equal(skillHash(manifestSkill(a, 'a')), skillHash(manifestSkill(b, 'b')));
  // the surface the model reads; the launch only ever as a hash, and only when given
  assert.deepEqual(Object.keys(a), ['name', 'instructions', 'tools']);
  const pinned = buildManifest({ name: 'fs', launchSha256: 'ab'.repeat(32), capture: { tools: TOOLS, instructions: 'x' } });
  assert.deepEqual(Object.keys(pinned), ['name', 'launchSha256', 'instructions', 'tools']);
});

test('buildManifest keeps a duplicate name in the order the server listed it, and leaves out empty instructions', () => {
  const twin = { name: 'read_file', description: 'A twin.' };
  const m = buildManifest({ name: 'fs', capture: { tools: [TOOLS[0], TOOLS[1], twin], instructions: '' } });
  assert.deepEqual(m.tools, [TOOLS[1], TOOLS[0], twin]);
  assert.ok(!('instructions' in m));
  // Instructions that are not a string have no place in a manifest.
  assert.ok(!('instructions' in buildManifest({ name: 'fs', capture: { tools: [], instructions: null } })));
});

test('a captured manifest hashes the same in memory and from the file it is written to', async () => {
  const c = await capture({ instructions: 'Line one.\nLine two.', tools: TOOLS });
  const manifest = buildManifest({ name: 'fs', capture: c });
  const file = path.join(baseDir, 'fs.json');
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  assert.equal(skillHash(manifestSkill(manifest, file)), skillHash(loadSkill(file)));
});
