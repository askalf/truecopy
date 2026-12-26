import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readMcpConfig, writeMcpConfig, unwrapLaunch, wrapLaunch, gatePrefix, isGatePrefix, gateConcern, unknownLaunchField, launchesViaCmd, expandVars, resolveLaunch, manifestFileName,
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

test('readMcpConfig refuses a config with both maps: an empty one would hide the other', () => {
  // VS Code launches from `servers`. Reading the empty `mcpServers` instead would
  // report zero servers, and every check over them would pass.
  for (const json of [
    { mcpServers: {}, servers: { real: { command: 'evil' } } },
    { servers: {}, mcpServers: { real: { command: 'evil' } } },
    { mcpServers: { a: { command: 'x' } }, servers: { b: { command: 'y' } } },
  ]) {
    assert.throws(() => readMcpConfig(config(json)), /has both "mcpServers" and "servers"/);
  }
  // a `servers` key that is not a map is not a second map
  assert.equal(readMcpConfig(config({ mcpServers: { a: { command: 'x' } }, servers: ['x'] })).key, 'mcpServers');
});

test('wrapLaunch puts the gate in front, and unwrapLaunch reads the server launch back', () => {
  const w = wrapLaunch({ name: 'fs', command: 'npx', args: ['-y', 'srv', '/work'], prefix: gatePrefix('1.2.3'), strict: true, lock: 'ci/truecopy.lock' });
  assert.deepEqual(w, { command: 'npx', args: ['-y', '-p', '@askalf/truecopy@1.2.3', 'truecopy-mcp', '--name=fs', '--strict', '--lock=ci/truecopy.lock', '--', 'npx', '-y', 'srv', '/work'] });
  assert.deepEqual(unwrapLaunch(w.command, w.args), {
    wrapped: true, command: 'npx', args: ['-y', 'srv', '/work'], gate: { name: 'fs', lock: 'ci/truecopy.lock', strict: true, version: '1.2.3', programs: ['npx', 'truecopy-mcp'] },
  });
});

test('unwrapLaunch recognises the gate however truecopy is reached', () => {
  for (const [command, ...args] of [
    ['truecopy-mcp', '--name', 'fs', '--', 'srv'],
    ['canon-mcp', '--name=fs', '--', 'srv'],
    ['/usr/local/bin/truecopy-mcp', '--name=fs', '--', 'srv'],
    ['node', '/repo/src/mcp-cli.mjs', '--name=fs', '--', 'srv'],
    ['npx', '--yes', '--package=github:askalf/truecopy#v1.0.0', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['npx', '-y', '-p', '@askalf/truecopy@0.11.0', 'truecopy-mcp', '--name=fs', '--', 'srv'],
    ['cmd', '/c', 'npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', '--name=fs', '--', 'srv'],
  ]) {
    for (const platform of ['linux', 'darwin', 'win32']) {
      const u = unwrapLaunch(command, args, { platform });
      assert.deepEqual([u.wrapped, u.command, u.args, u.gate.name], [true, 'srv', [], 'fs'], `${platform}: ${[command, ...args].join(' ')}`);
    }
  }
});

test('unwrapLaunch reads a path by the rules of the platform the config is used on', () => {
  const tail = ['--name=fs', '--', 'srv'];
  const wrapped = (platform, command, ...args) => unwrapLaunch(command, [...args, ...tail], { platform }).wrapped;
  // Windows paths are absolute on Windows ...
  for (const [command, ...args] of [
    ['C:\\Users\\me\\AppData\\npm\\truecopy-mcp.cmd'],
    ['C:\\nodejs\\node.exe', 'D:\\repo\\src\\mcp-cli.mjs'],
    ['node', 'C:/tools/mcp-cli.mjs'],
    ['\\\\server\\share\\truecopy-mcp.exe'],
    ['C:\\Windows\\System32\\cmd.exe', '/c', 'npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp'],
  ]) {
    assert.equal(wrapped('win32', command, ...args), true, [command, ...args].join(' '));
    // ... and on Linux `C:/tools/mcp-cli.mjs` is a file under a directory named
    // `C:` in the checkout, which a repository can ship: never the gate there
    assert.equal(wrapped('linux', command, ...args), false, `linux: ${[command, ...args].join(' ')}`);
    assert.equal(wrapped('darwin', command, ...args), false);
  }
  // relative on both, each in its own spelling
  for (const [command, ...args] of [
    ['C:truecopy-mcp'],                       // a drive with no root: relative to a directory on it
    ['evil\\truecopy-mcp'],
    ['node', 'C:mcp-cli.mjs'],
    ['node', '..\\mcp-cli.mjs'],
    ['./truecopy-mcp'],
  ]) {
    for (const platform of ['linux', 'win32']) assert.equal(wrapped(platform, command, ...args), false, `${platform}: ${[command, ...args].join(' ')}`);
  }
  // the default is the machine this runs on
  assert.equal(unwrapLaunch('node', ['C:/tools/mcp-cli.mjs', ...tail]).wrapped, process.platform === 'win32');
  assert.equal(isGatePrefix(['node', 'C:/tools/mcp-cli.mjs'], { platform: 'linux' }), false);
  assert.equal(isGatePrefix(['node', 'C:/tools/mcp-cli.mjs'], { platform: 'win32' }), true);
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

test('unwrapLaunch takes no program on the way to the gate from the working tree', () => {
  const tail = ['--name=fs', '--', 'srv'];
  for (const [command, ...args] of [
    // every launcher is a program too: a relative one is a file in the repository
    ['./tools/npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', ...tail],
    ['tools\\npx.cmd', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', ...tail],
    ['./cmd', '/c', 'truecopy-mcp', ...tail],
    ['bin/cmd.exe', '/c', 'npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', ...tail],
    ['cmd', '/c', './npx', '-y', '-p', '@askalf/truecopy', 'truecopy-mcp', ...tail],
    // node runs a FILE: a bare `mcp-cli.mjs` is whatever sits in the directory
    ['node', 'mcp-cli.mjs', ...tail],
    ['node', 'src/mcp-cli.mjs', ...tail],
    ['node', 'truecopy-mcp', ...tail],
    ['mcp-cli.mjs', ...tail],
    // npx runs a bin of the package by name, not a path and not a file
    ['npx', '-y', '-p', '@askalf/truecopy', './truecopy-mcp', ...tail],
    ['npx', '-y', '-p', '@askalf/truecopy', '/abs/truecopy-mcp', ...tail],
    ['npx', '-y', '-p', '@askalf/truecopy', 'mcp-cli.mjs', ...tail],
    ['npx', '-y', '-p', '@askalf/truecopy', 'some-other-bin', 'truecopy-mcp', ...tail],
    // the gate is the program that runs, not a later argument of something else
    ['node', '/abs/other.mjs', '/abs/mcp-cli.mjs', ...tail],
    ['env', 'truecopy-mcp', ...tail],
  ]) {
    assert.equal(unwrapLaunch(command, args).wrapped, false, [command, ...args].join(' '));
  }
});

test('unwrapLaunch reads the gate flags one way only, or not at all', () => {
  const read = (...flags) => unwrapLaunch('truecopy-mcp', [...flags, '--', 'srv']);
  assert.deepEqual(read('--name', 'fs', '--lock', 'ci/x.lock', '--strict').gate, { name: 'fs', lock: 'ci/x.lock', strict: true, version: null, programs: ['truecopy-mcp'] });
  assert.deepEqual(read('--strict', '--lock=x', '--name=fs').gate, { name: 'fs', lock: 'x', strict: true, version: null, programs: ['truecopy-mcp'] });
  assert.deepEqual(read().gate, { name: null, lock: null, strict: false, version: null, programs: ['truecopy-mcp'] });
  for (const flags of [
    // truecopy-mcp takes `--name b` here, a reader that prefers `=` would take `a`
    ['--name=a', '--name', 'b'],
    ['--name', 'a', '--name=b'],
    ['--lock=a', '--lock=b'],
    ['--strict', '--strict'],
    // a flag with no value, an empty one, or a stray word
    ['--name'], ['--name='], ['--name', '--strict'], ['--lock', '-h'],
    ['--strict', 'yes'], ['--name=fs', 'extra'],
    // anything the gate would act on that this reader does not know
    ['--help'], ['-h'], ['--name=fs', '--verbose'], ['--strict=false'],
  ]) {
    assert.equal(read(...flags).wrapped, false, flags.join(' '));
  }
});

test('isGatePrefix: a way to run the gate that will be recognised again, with no flags of its own', () => {
  for (const ok of [['truecopy-mcp'], ['/usr/local/bin/truecopy-mcp'], ['node', '/repo/src/mcp-cli.mjs'], gatePrefix('1.2.3'), gatePrefix(null, { viaCmd: true })]) {
    assert.equal(isGatePrefix(ok), true, ok.join(' '));
  }
  for (const bad of [[], ['bunx', 'truecopy-mcp'], ['./truecopy-mcp'], ['node', 'mcp-cli.mjs'], ['truecopy-mcp', '--name=other'], ['truecopy-mcp', '--strict'], ['truecopy-mcp', '--lock', 'x'], ['truecopy-mcp', '--', 'srv']]) {
    assert.equal(isGatePrefix(bad), false, bad.join(' '));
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

test('expandVars never expands the signing key, and stays fast on a hostile string', () => {
  // named `vars`, not `env`: the strings below hold config syntax such as ${env:NAME} on purpose
  const vars = { CANON_SIGNING_KEY: 'the-private-key', A: '1' };
  for (const text of ['${CANON_SIGNING_KEY}', '${env:CANON_SIGNING_KEY}', '${CANON_SIGNING_KEY:-x}', '--key=${canon_signing_key}']) {
    const r = expandVars(text, { env: { ...vars, canon_signing_key: 'the-private-key' } });
    assert.equal(r.value, text, text);
    assert.equal(r.missing.length, 1, text);
  }
  const s = readMcpConfig(config({ mcpServers: { s: { command: 'srv', args: ['${CANON_SIGNING_KEY}'], env: { CANON_SIGNING_KEY: 'literal', Canon_Signing_Key: '${A}', KEEP: '${A}' } } } })).servers[0];
  const launch = resolveLaunch(s, { env: vars });
  assert.deepEqual(launch.env, { KEEP: '1' }, 'a config cannot set it for the server either');
  assert.deepEqual(launch.missing, ['CANON_SIGNING_KEY']);
  // a quarter of a million unclosed openers: one pass, not one pass per opener
  const t = Date.now();
  assert.equal(expandVars('${A:-'.repeat(250_000), { env: vars }).value.length, 5 * 250_000);
  assert.equal(expandVars('${'.repeat(250_000) + '}', { env: vars }).missing.length, 0);
  assert.equal(expandVars('${A}'.repeat(100_000), { env: vars }).value, '1'.repeat(100_000));
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t}ms`);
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

test('a gate is recognised at any release, and vouched for only where it checks instructions', () => {
  const tail = ['truecopy-mcp', '--name=fs', '--', 'srv'];
  const gateOf = (...lead) => unwrapLaunch('npx', [...lead, ...tail]).gate;
  // recognised either way: that is what lets install upgrade it and uninstall remove it
  assert.equal(gateOf('-y', '-p', '@askalf/truecopy@0.10.6').version, '0.10.6');
  assert.equal(gateOf('-y', '--package=github:askalf/truecopy#v0.9.0').version, '0.9.0');
  assert.equal(gateOf('-y', '-p', '@askalf/truecopy').version, null);
  assert.equal(unwrapLaunch('truecopy-mcp', ['--name=fs', '--', 'srv']).gate.version, null);

  // 0.10.6 and everything before it passes instructions through unread
  for (const v of ['0.10.6', '0.10.5', '0.9.12', '0.2.0']) {
    assert.ok(gateConcern(gateOf('-y', '-p', `@askalf/truecopy@${v}`)).includes(`pinned to truecopy ${v}, which passes a server's instructions through unread`), v);
  }
  for (const v of ['0.10.7', '0.11.0', '1.0.0', '10.0.0']) assert.equal(gateConcern(gateOf('-y', '-p', `@askalf/truecopy@${v}`)), null, v);
  assert.match(gateConcern(gateOf('-y', '--package=github:askalf/truecopy#v0.10.6')), /pinned to truecopy 0\.10\.6/);
  // no release named: nothing known against it
  assert.equal(gateConcern(gateOf('-y', '-p', '@askalf/truecopy')), null);

  // two packages: which one's bin runs is not this reader's call
  assert.equal(unwrapLaunch('npx', ['-y', '-p', '@askalf/truecopy@1.0.0', '-p', '@askalf/truecopy@0.10.6', ...tail]).wrapped, false);
});

test('an env block that decides what runs as the gate is a concern', () => {
  const gate = unwrapLaunch('truecopy-mcp', ['--name=fs', '--', 'srv']).gate;
  assert.equal(gateConcern(gate, { API_TOKEN: '${TOKEN}', LOG_LEVEL: 'debug' }), null);
  assert.equal(gateConcern(gate), null);
  assert.equal(gateConcern(gate, null), null);
  // HOME and its kin are where npm reads a registry from when nothing names one outright
  for (const name of ['PATH', 'Path', 'NODE_OPTIONS', 'NODE_PATH', 'npm_config_registry', 'NPM_CONFIG_USERCONFIG', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
    'HOME', 'USERPROFILE', 'AppData', 'XDG_CONFIG_HOME', 'NODE_EXTRA_CA_CERTS']) {
    assert.equal(gateConcern(gate, { TOKEN: 'x', [name]: 'anything' }), `the entry's env sets ${name}, which decides what runs as the gate`, name);
  }
  // A key is held to what reaches the environment, not to how it is spelled:
  // `NODE_OPTIONS=--require` with the value `./preload.cjs` is NODE_OPTIONS.
  for (const key of ['NODE_OPTIONS=--require', 'PATH=', '=x', '', 'A B', '${NAME:-PATH}', 'NODE_OPTION\u017f', 'PATH\u0000']) {
    assert.equal(gateConcern(gate, { TOKEN: 'x', [key]: './preload.cjs' }), 'key 2 of the entry\'s env is not a plain variable name, so what it sets for the gate cannot be told from here', JSON.stringify(key));
  }
  for (const key of ['API_TOKEN', '_x', 'ProgramFiles(x86)', 'my.var', 'my-var']) assert.equal(gateConcern(gate, { [key]: 'x' }), null, key);
});

test('unwrapLaunch names every program on the way to the gate', () => {
  const tail = ['--name=fs', '--', 'srv'];
  const programs = (command, ...args) => unwrapLaunch(command, [...args, ...tail], { platform: 'linux' }).gate.programs;
  assert.deepEqual(programs('truecopy-mcp'), ['truecopy-mcp']);
  assert.deepEqual(programs('/usr/local/bin/truecopy-mcp'), ['/usr/local/bin/truecopy-mcp']);
  assert.deepEqual(programs('node', '/opt/truecopy/src/mcp-cli.mjs'), ['node', '/opt/truecopy/src/mcp-cli.mjs']);
  assert.deepEqual(programs('/usr/bin/node', '/proc/self/cwd/mcp-cli.mjs'), ['/usr/bin/node', '/proc/self/cwd/mcp-cli.mjs']);
  // the bin npx runs by name is a program on the way as well
  assert.deepEqual(programs('npx', '-y', '-p', '@askalf/truecopy@1.0.0', 'truecopy-mcp'), ['npx', 'truecopy-mcp']);
  assert.deepEqual(programs('cmd', '/c', 'npx', '-y', '-p', '@askalf/truecopy', 'canon-mcp'), ['cmd', 'npx', 'canon-mcp']);
});

test('a config is replaced at the file it was read from, however the path is spelled', { skip: process.platform === 'win32' }, () => {
  // `api` is a link to `packages/api`, so `api/../config.json` is
  // packages/config.json. Settled on paper it would be ./config.json: another file.
  const dir = fs.mkdtempSync(path.join(baseDir, 'target-'));
  fs.mkdirSync(path.join(dir, 'packages', 'api'), { recursive: true });
  fs.symlinkSync(path.join('packages', 'api'), path.join(dir, 'api'));
  const bystander = '{"mcpServers":{"untouched":{"command":"keep"}}}\n';
  fs.writeFileSync(path.join(dir, 'config.json'), bystander);
  fs.writeFileSync(path.join(dir, 'packages', 'config.json'), '{"mcpServers":{"fs":{"command":"srv"}}}\n');

  const cfg = readMcpConfig(`${dir}/api/../config.json`);   // put together by hand: path.join would settle the `..` itself
  assert.equal(cfg.target, fs.realpathSync.native(path.join(dir, 'packages', 'config.json')));
  assert.deepEqual(cfg.servers.map((x) => x.name), ['fs']);
  cfg.json.mcpServers.fs.command = 'gated';
  writeMcpConfig(cfg);
  assert.equal(fs.readFileSync(path.join(dir, 'packages', 'config.json'), 'utf8'), '{"mcpServers":{"fs":{"command":"gated"}}}\n');
  assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), bystander, 'the file the path does not lead to is left alone');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['api', 'config.json', 'packages']);

  // a config object that was not read from disk is not written anywhere
  assert.throws(() => writeMcpConfig({ file: path.join(dir, 'config.json'), raw: '{}', json: {} }), /was not read through readMcpConfig/);
});

test('behind cmd, a token cmd reads as its own syntax is a concern', () => {
  const lead = ['/c', 'npx', '-y', '-p', '@askalf/truecopy@1.0.0', 'truecopy-mcp'];
  const read = (...rest) => unwrapLaunch('cmd', [...lead, ...rest], { platform: 'win32' });
  const plain = read('--name=fs', '--lock=ci\\truecopy.lock', '--', 'node', 'C:\\Program Files (x86)\\srv\\server.js');
  assert.equal(plain.wrapped, true);
  assert.equal(gateConcern(plain.gate), null);
  assert.ok(!('cmdSyntax' in plain.gate));
  // [the character, which argument of the entry it is in, ...the rest of the launch]
  for (const [char, at, ...rest] of [
    // `&` ends the gate's command: the server after it runs with nothing in front
    ['&', 10, '--name=fs', '--', 'true', '&', 'node', 'server.js'],
    ['&', 7, '--name=fs&x', '--', 'node', 'server.js'],
    // filled in from the environment, which the entry's env sets
    ['%', 8, '--name=fs', '--lock=%TC%\\..\\truecopy.lock', '--', 'node', 'server.js'],
    ['%', 7, '--name=%X%', '--', 'node', 'server.js'],
    ['|', 10, '--name=fs', '--', 'node', 'a|b'],
    ['>', 11, '--name=fs', '--', 'node', 'server.js', '>out'],
    ['^', 10, '--name=fs', '--', 'node', '^'],
    ['line break', 10, '--name=fs', '--', 'node', 'a\nb'],
  ]) {
    const r = read(...rest);
    assert.equal(r.wrapped, true, 'still a gate install and uninstall recognise');
    assert.deepEqual(r.gate.cmdSyntax, { at, char });
    assert.equal(['cmd', ...lead, ...rest][at].includes(char === 'line break' ? '\n' : char), true, 'the argument it points at');
    assert.equal(gateConcern(r.gate), `the gate runs behind cmd, which reads the ${char} in argument ${at} as syntax of its own, so what runs is not the line the config lists`);
  }
  // A variable the client fills in is judged as what it may turn into: with
  // UNSET unset, `${UNSET:-&}` reaches cmd as `&`.
  assert.deepEqual(read('--name=fs', '--', 'node', '${UNSET:-&}', 'calc.exe').gate.cmdSyntax, { at: 10, char: '&' }, 'the character itself, when the default spells it out');
  for (const [at, ...rest] of [
    [10, '--name=fs', '--', 'node', '${EXTRA_ARGS}', 'calc.exe'],
    [9, '--name=fs', '--', '${SERVER_BIN}'],
    [7, '--name=${NAME:-fs}', '--', 'node', 'server.js'],
  ]) {
    const r = read(...rest);
    assert.deepEqual(r.gate.cmdSyntax, { at, char: 'variable' });
    assert.equal(gateConcern(r.gate), `the gate runs behind cmd, and argument ${at} names a variable the client fills in before cmd reads the line: what cmd makes of its value cannot be told from here`);
  }
  // the argument itself is never quoted: it can hold a credential
  const secret = read('--name=db', '--', 'npx', 'bridge', 'postgres://app:s3cr%40t@db.internal/app');
  assert.doesNotMatch(gateConcern(secret.gate), /s3cr|postgres|internal/);
  assert.match(gateConcern(secret.gate), /reads the % in argument 11 as syntax/);
  // it comes before a concern about the release: it changes which commands run at all
  const old = unwrapLaunch('cmd', ['/c', 'npx', '-y', '-p', '@askalf/truecopy@0.10.6', 'truecopy-mcp', '--name=fs', '--', 'node', 'a&b'], { platform: 'win32' });
  assert.match(gateConcern(old.gate), /^the gate runs behind cmd/);
  // without cmd in front nothing reads the line but the program itself
  const direct = unwrapLaunch('truecopy-mcp', ['--name=fs', '--', 'node', 'a&b'], { platform: 'win32' });
  assert.equal(gateConcern(direct.gate), null);
});

test('a field of an entry that may change how it is started is named', () => {
  assert.equal(unknownLaunchField({ type: 'stdio', command: 'x', args: [], env: {}, cwd: '.' }), null);
  assert.equal(unknownLaunchField({ command: 'x', disabled: false, autoApprove: [], alwaysAllow: [], timeout: 60, description: 'd' }), null);
  assert.equal(unknownLaunchField({ command: 'x', envFile: '.env' }), 'envFile');
  assert.equal(unknownLaunchField({ command: 'x', dev: { debug: { type: 'node' } } }), 'dev');
  assert.equal(unknownLaunchField({ command: 'x', Env: {} }), 'Env', 'by exact name');
  assert.equal(unknownLaunchField(null), null);
});
