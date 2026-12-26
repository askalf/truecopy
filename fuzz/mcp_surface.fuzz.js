// Fuzz the two places truecopy reads an MCP surface it did not write: the
// runtime gate over a live server's replies, and the launch line of a client
// config. The contracts:
//   - inspectServer never throws, and never forwards an `instructions` member
//     that is not the exact text the lock pinned, whatever shape the reply or
//     the lock entry takes.
//   - unwrapLaunch never throws, and what it reports as the server's own launch
//     is always a suffix of the launch it was given: it can strip a wrapper, it
//     cannot invent a command.
import { inspectServer } from '../src/mcp.mjs';
import { unwrapLaunch, splitCommand, expandVars, gateConcern } from '../src/mcp-config.mjs';
import { instructionsHash } from '../src/skill.mjs';

const PINNED = 'Call read_file with an absolute path.';

export function fuzz(data) {
  const s = data.toString('utf8');
  const lines = s.split('\n');

  const entries = [
    null,
    { verdict: 'clean', parts: null },
    { verdict: 'clean', parts: { '(instructions)': instructionsHash(PINNED) } },
    { verdict: 'flagged', parts: Object.assign(Object.create(null), { '(instructions)': instructionsHash(s) }) },
    { verdict: 'clean', parts: { '(instructions)': s } },
  ];
  let fuzzed;
  try { fuzzed = JSON.parse(s); } catch { fuzzed = s; }
  const replies = [
    { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', instructions: s } },
    { jsonrpc: '2.0', id: 1, result: { instructions: fuzzed, tools: [{ name: lines[0], description: s }] } },
    { jsonrpc: '2.0', id: 1, result: fuzzed },
    [{ jsonrpc: '2.0', id: 1, result: { instructions: s } }, fuzzed],
    fuzzed,
  ];
  for (const entry of entries) {
    for (const strict of [false, true]) {
      for (const reply of replies) {
        const state = { blocked: new Set(), allowedNames: new Set(), listed: false };
        const r = inspectServer(JSON.stringify(reply), state, { entry, strict });
        if (!r || r.forward === undefined) continue;
        const out = JSON.parse(r.forward);
        for (const m of Array.isArray(out) ? out : [out]) {
          const res = m && m.result;
          if (!res || typeof res !== 'object' || Array.isArray(res) || !Object.hasOwn(res, 'instructions')) continue;
          const text = res.instructions;
          if (text === '') continue;
          const pinned = entry && entry.parts && typeof entry.parts === 'object' ? entry.parts['(instructions)'] : undefined;
          if (typeof text !== 'string' || pinned !== instructionsHash(text)) {
            throw new Error(`the gate forwarded instructions the lock does not pin: ${JSON.stringify(text).slice(0, 200)}`);
          }
        }
      }
    }
  }

  // The config's launch line: the first input line is the command, the rest its args.
  const [command = '', ...args] = lines;
  for (const [c, a] of [[command, args], ['npx', ['-y', '-p', '@askalf/truecopy', 'truecopy-mcp', ...args]], ['truecopy-mcp', args]]) {
    const u = unwrapLaunch(c, a);
    if (typeof u.wrapped !== 'boolean' || typeof u.command !== 'string' || !Array.isArray(u.args)) {
      throw new Error('unwrapLaunch returned a malformed shape');
    }
    if (u.wrapped) {
      // whether status vouches for a recognised gate is always an answer, never a throw
      const concern = gateConcern(u.gate, { [command]: 'x' });
      if (concern !== null && typeof concern !== 'string') throw new Error('gateConcern returned neither a reason nor null');
      if (u.gate.version !== null && !/^\d+\.\d+\.\d+$/.test(u.gate.version)) throw new Error(`unwrapLaunch read a release that is not one: ${JSON.stringify(u.gate.version)}`);
      const tokens = [String(c), ...a.map(String)];
      if (!Array.isArray(u.gate.programs) || !u.gate.programs.length || u.gate.programs.some((t) => !tokens.includes(t))) {
        throw new Error(`unwrapLaunch named a program that is not in the launch: ${JSON.stringify(u.gate.programs).slice(0, 200)}`);
      }
    }
    const given = [String(c), ...a.map(String)];
    const own = [u.command, ...u.args];
    const suffix = given.slice(given.length - own.length);
    if (own.length > given.length || own.some((t, i) => t !== suffix[i])) {
      throw new Error(`unwrapLaunch invented a launch: ${JSON.stringify(own).slice(0, 200)}`);
    }
    if (u.wrapped && (!u.gate || given[given.length - own.length - 1] !== '--')) {
      throw new Error('unwrapLaunch reported a wrap with no gate separator in front of the server launch');
    }
  }
  // A gate named by a relative path is a file in the working tree, never the gate.
  for (const platform of ['linux', 'win32']) {
    if (unwrapLaunch(`./${command}`, ['--name=x', '--', 'srv'], { platform }).wrapped || unwrapLaunch(`x/${command}`, ['--name=x', '--', 'srv'], { platform }).wrapped) {
      throw new Error(`unwrapLaunch took a relative path for the gate (${platform}): ${JSON.stringify(command).slice(0, 200)}`);
    }
    // what is the gate by Linux rules is the gate by Windows rules too, never the reverse only
    if (platform === 'linux' && unwrapLaunch(command, args, { platform }).wrapped && !unwrapLaunch(command, args, { platform: 'win32' }).wrapped && !/[:]/.test(lines.join(''))) {
      throw new Error(`a launch gated by Linux path rules is not gated by Windows rules: ${JSON.stringify(lines).slice(0, 200)}`);
    }
  }
  // Config variables: never throws, and what is not a variable comes back as it was.
  const ex = expandVars(s, { env: { A: '1' }, cwd: '/w' });
  if (typeof ex.value !== 'string' || !Array.isArray(ex.missing)) throw new Error('expandVars returned a malformed shape');
  if (!s.includes('${') && ex.value !== s) throw new Error('expandVars changed a string that holds no variable');
  // `mcp install --command` text: never throws, and splits into strings.
  if (splitCommand(s).some((t) => typeof t !== 'string')) throw new Error('splitCommand returned a part that is not a string');
}
