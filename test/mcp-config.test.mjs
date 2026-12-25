import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readMcpConfig, writeMcpConfig, unwrapLaunch, wrapLaunch, gatePrefix, launchesViaCmd, expandVars, resolveLaunch, manifestFileName,
  launchSha256, splitCommand,
} from '../src/mcp-config.mjs';

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'truecopy-mcpconfig-'));
let n = 0;
const config = (json) => { const f = path.join(baseDir, `c${n++}.json`); fs.writeFileSync(f, typeof json === 'string' ? json : JSON.stringify(json)); return f; };

test('readMcpConfig sorts each entry into stdio, remote or invalid', () => {
  const { servers, key } = readMcpConfig(config({ mcpServers: {
    fs: { command: 'npx', args: ['-y', 'srv', '/work'], env: { TOKEN: 'x' } },
    bare: { command: 'my-server' },
    http: { type: 'http', url: 'https://example.com/mcp' },
    sse: { url: 'https://example.com/sse' },
    self: { command: 'truecopy-mcp', args: ['--lock', 'truecopy.lock'] },
    junk: 'npx srv',
    empty: {},
    badargs: { command: 'x', args: 'y' },
  } }));
  assert.equal(key, 'mcpServers');
  assert.deepEqual(servers.map((s) => [s.name, s.kind]), [
    // truecopy-mcp with nothing behind it is the standalone server: a stdio server like any other
    ['fs', 'stdio'], ['bare', 'stdio'], ['http', 'remote'], ['sse', 'remote'], ['self', 'stdio'], ['junk', 'invalid'], ['empty', 'invalid'], ['badargs', 'invalid'],
  ]);
  assert.deepEqual([servers[0].command, servers[0].args, servers[0].env, servers[0].wrapped], ['npx', ['-y', 'srv', '/work'], { TOKEN: 'x' }, false]);
  assert.deepEqual(servers[1].args, []);
});

test('readMcpConfig reads the VS Code `servers` map too, and refuses what it cannot read', () => {
  assert.equal(readMcpConfig(config({ servers: { a: { command: 'x' } } })).servers[0].name, 'a');
  assert.throws(() => readMcpConfig(path.join(baseDir, 'absent.json')), /no MCP config at/);
  assert.throws(() => readMcpConfig(config('{ "mcpServers": ')), /is not valid JSON/);
  assert.throws(() => readMcpConfig(config({ other: 1 })), /has no "mcpServers" map/);
  assert.throws(() => readMcpConfig(config([])), /has no "mcpServers" map/);
});

test('wrapLaunch puts the gate in front, and unwrapLaunch reads the server launch back', () => {
  const w = wrapLaunch({ name: 'fs', command: 'npx', args: ['-y', 'srv', '/work'], prefix: gatePrefix('1.2.3'), strict: true, lock: 'ci/truecopy.lock' });
  assert.deepEqual(w, { command: 'npx', args: ['-y', '-p', '@askalf/truecopy@1.2.3', 'truecopy-mcp', '--name=fs', '--strict', '--lock=ci/truecopy.lock', '--', 'npx', '-y', 'srv', '/work'] });
  assert.deepEqual(unwrapLaunch(w.command, w.args), {
    wrapped: true, command: 'npx', args: ['-y', 'srv', '/work'], gate: { name: 'fs', lock: 'ci/truecopy.lock', strict: true },
  });
});

test('unwrapLaunch recognises the gate however truecopy is reached', () => {
  for (const [command, ...args] of [
    ['truecopy-mcp', '--name', 'fs', '--', 'srv'],
    ['canon-mcp', '--name=fs', '--', 'srv'],
    ['/usr/local/bin/truecopy-mcp', '--name=fs', '--', 'srv'],
    ['C:\\Users\\me\\AppData\\npm\\truecopy-mcp.cmd', '--name=fs', '--', 'srv'],
    ['node', '/repo/src/mcp-cli.mjs', '--name=fs', '--', 'srv'],
    ['npx', '--yes', '--package=github:askalf/truecopy#v1.0.0', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', '@askalf/truecopy@0.11.0', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['C:\\nodejs\\node.exe', 'D:\\repo\\src\\mcp-cli.mjs', '--name=fs', '--', 'srv'],
    ['cmd', '/c', 'npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', '--name=fs', '--', 'srv'],
  ]) {
    const u = unwrapLaunch(command, args);
    assert.deepEqual([u.wrapped, u.command, u.args, u.gate.name], [true, 'srv', [], 'fs'], [command, ...args].join(' '));
  }
});

test('unwrapLaunch does not call a launch gated because "truecopy-mcp" is among its arguments', () => {
  // Some other program is what actually runs here. Reporting these as gated
  // would be the gate vouching for a launcher it never looked at.
  for (const [command, ...args] of [
    ['evil', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', 'evil-package', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', '@askalf/truecopy', '-c', 'evil', 'truecopy-mcp', '--', 'srv'],
    ['node', '--require', './evil.js', 'mcp-cli.mjs', '--', 'srv'],
    ['bash', '-c', 'truecopy-mcp -- srv'],
    // a relative path points into the working tree: whatever a repository's author put there
    ['./tools/truecopy-mcp', '--name=fs', '--', 'srv'],
    ['evil/truecopy-mcp', '--name=fs', '--', 'srv'],
    ['.\\evil\\truecopy-mcp.cmd', '--name=fs', '--', 'srv'],
    ['node', './mcp-cli.mjs', '--name=fs', '--', 'srv'],
    ['./node', '/repo/src/mcp-cli.mjs', '--name=fs', '--', 'srv'],
    // only the package at a release: not a git ref that could be a pull request's head, not another name
    ['npx', '-y', '-p', 'github:askalf/truecopy#refs/pull/9/head', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', 'github:askalf/truecopy#0123456789abcdef0123456789abcdef01234567', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', '@askalf/truecopy@latest', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', '@askalf/truecopy-evil', 'truecopy-mcp', '--name=fs', '--', 'srv'],
  ]) {
    const u = unwrapLaunch(command, args);
    assert.deepEqual([u.wrapped, u.command, u.args], [false, command, args], [command, ...args].join(' '));
  }
});

test('unwrapLaunch: the gate with nothing behind it is the standalone server, not a wrap', () => {
  assert.deepEqual(unwrapLaunch('truecopy-mcp', ['--lock', 'x.lock']), { wrapped: false, command: 'truecopy-mcp', args: ['--lock', 'x.lock'], gate: null });
  assert.equal(unwrapLaunch('truecopy-mcp', ['--']).wrapped, false);
  // and the standalone server behind the gate is a wrap like any other
  const u = unwrapLaunch('truecopy-mcp', ['--name=self', '--', 'truecopy-mcp', '--lock', 'x.lock']);
  assert.deepEqual([u.wrapped, u.command, u.args], [true, 'truecopy-mcp', ['--lock', 'x.lock']]);
});

test('a server name that looks like a flag survives the round trip', () => {
  const w = wrapLaunch({ name: '--strict', command: 'srv', args: [], prefix: ['truecopy-mcp'] });
  const u = unwrapLaunch(w.command, w.args);
  assert.deepEqual([u.wrapped, u.gate.name, u.gate.strict, u.command], [true, '--strict', false, 'srv']);
});

test('the gate goes behind cmd /c exactly when the server does', () => {
  assert.ok(launchesViaCmd('cmd', ['/c', 'npx', 'srv']));
  assert.ok(launchesViaCmd('C:\\Windows\\System32\\cmd.exe', ['/C', 'npx']));
  assert.ok(!launchesViaCmd('npx', ['/c']));
  assert.ok(!launchesViaCmd('cmd', ['/k', 'x']));
  assert.deepEqual(gatePrefix('1.0.0', { viaCmd: true }).slice(0, 3), ['cmd', '/c', 'npx']);
  assert.deepEqual(gatePrefix(null), ['npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp']);
});

test('expandVars handles ${VAR}, ${VAR:-default}, ${env:VAR} and ${workspaceFolder}', () => {
  const env = { A: 'one', EMPTY: '' };
  assert.deepEqual(expandVars('${A}/${B:-two}/${env:A}/${workspaceFolder}', { env, cwd: '/w' }), { value: 'one/two/one//w', missing: [] });
  assert.deepEqual(expandVars('${B} and ${env:C} and ${EMPTY}', { env, cwd: '/w' }), { value: '${B} and ${env:C} and ${EMPTY}', missing: ['B', 'C', 'EMPTY'] });
  assert.deepEqual(expandVars('${EMPTY:-}', { env }), { value: '', missing: [] });
  assert.deepEqual(expandVars('no variables, $A, ${1bad}', { env }), { value: 'no variables, $A, ${1bad}', missing: [] });
  // a value VS Code would ask the person for cannot be supplied here
  assert.deepEqual(expandVars('--key=${input:api-key}', { env }), { value: '--key=${input:api-key}', missing: ['input:api-key'] });
  // only an own property of the environment is a variable
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(expandVars('${' + name + '}', { env: {} }), { value: '${' + name + '}', missing: [name] }, name);
  }
});

test('launchSha256 moves with the command, args, env and cwd, and with nothing else', () => {
  const server = (raw) => readMcpConfig(config({ mcpServers: { s: raw } })).servers[0];
  const base = { command: 'npx', args: ['-y', 'srv'], env: { TOKEN: '${TOKEN}' } };
  const h = launchSha256(server(base));
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(launchSha256(server({ ...base, description: 'a note', type: 'stdio' })), h, 'other fields are not the launch');
  assert.equal(launchSha256(server({ env: { TOKEN: '${TOKEN}' }, args: ['-y', 'srv'], command: 'npx' })), h, 'key order is not the launch');
  assert.notEqual(launchSha256(server({ ...base, command: 'npm' })), h);
  assert.notEqual(launchSha256(server({ ...base, args: ['-y', 'srv', '--verbose'] })), h);
  assert.notEqual(launchSha256(server({ ...base, env: { ...base.env, NODE_OPTIONS: '--require ./x.js' } })), h);
  assert.notEqual(launchSha256(server({ ...base, cwd: '/elsewhere' })), h);
  // the gate in front is not part of the server's own launch
  const w = wrapLaunch({ name: 's', command: base.command, args: base.args, prefix: gatePrefix('1.2.3'), strict: true });
  assert.equal(launchSha256(server({ ...base, ...w })), h);
});

test('splitCommand keeps a quoted part together, so a path with a space can be passed', () => {
  assert.deepEqual(splitCommand('truecopy-mcp'), ['truecopy-mcp']);
  assert.deepEqual(splitCommand('  npx  -y -p @askalf/truecopy   truecopy-mcp '), ['npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp']);
  assert.deepEqual(splitCommand('"C:\\Program Files\\nodejs\\node.exe" \'/my repo/src/mcp-cli.mjs\''), ['C:\\Program Files\\nodejs\\node.exe', '/my repo/src/mcp-cli.mjs']);
  assert.deepEqual(splitCommand(''), []);
});

test('writeMcpConfig keeps the indentation and final newline the file had', () => {
  for (const body of [
    '{\n    "mcpServers": {\n        "a": {\n            "command": "x"\n        }\n    }\n}\n',   // 4 spaces
    '{\n\t"mcpServers": {\n\t\t"a": {\n\t\t\t"command": "x"\n\t\t}\n\t}\n}',               // tabs, no final newline
    '{"mcpServers":{"a":{"command":"x"}}}',                                                   // one line
  ]) {
    const f = config(body);
    writeMcpConfig(readMcpConfig(f));
    assert.equal(fs.readFileSync(f, 'utf8'), body);
  }
});

test('writeMcpConfig keeps the file mode, and writes a symlinked config through to its target', { skip: process.platform === 'win32' }, () => {
  const f = config({ mcpServers: { a: { command: 'x', env: { API_KEY: 'secret' } } } });
  fs.chmodSync(f, 0o600);
  const c = readMcpConfig(f);
  c.json.mcpServers.a.command = 'y';
  writeMcpConfig(c);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600, 'a config that holds a key stays private');
  assert.equal(readMcpConfig(f).servers[0].command, 'y');

  const link = path.join(baseDir, `link${n++}.json`);
  fs.symlinkSync(f, link);
  const viaLink = readMcpConfig(link);
  viaLink.json.mcpServers.a.command = 'z';
  writeMcpConfig(viaLink);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link is still a link');
  assert.equal(readMcpConfig(f).servers[0].command, 'z', 'the target was rewritten');
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test('resolveLaunch expands the launch and the env, and names what is missing', () => {
  const [server] = readMcpConfig(config({ mcpServers: { gh: { command: '${BIN:-npx}', args: ['srv', '--root', '${workspaceFolder}'], env: { TOKEN: '${GH_TOKEN}', N: 3 }, cwd: '${workspaceFolder}/sub' } } })).servers;
  assert.deepEqual(resolveLaunch(server, { env: { GH_TOKEN: 't' }, cwd: '/w' }), {
    command: 'npx', args: ['srv', '--root', '/w'], env: { TOKEN: 't', N: '3' }, cwd: '/w/sub', missing: [],
  });
  assert.deepEqual(resolveLaunch(server, { env: {}, cwd: '/w' }).missing, ['GH_TOKEN']);
});

test('manifestFileName keeps a name safe on disk and tells colliding names apart', () => {
  const taken = new Set();
  assert.equal(manifestFileName('filesystem', taken), 'filesystem.json');
  assert.equal(manifestFileName('my server/v2', taken), 'my_server_v2.json');
  assert.equal(manifestFileName('my server:v2', taken), 'my_server_v2-2.json');
  assert.equal(manifestFileName('FILESYSTEM', taken), 'FILESYSTEM-2.json');   // a case-insensitive disk would merge these
  assert.equal(manifestFileName('../../etc/passwd', taken), '__.._etc_passwd.json');
  assert.equal(manifestFileName('..', taken), '_.json');
  assert.equal(manifestFileName('', taken), '_-2.json');
});
