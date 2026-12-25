// Stub MCP server for the live-capture tests (outside test/ so the test runner
// does not load it). It serves whatever its state file holds, re-read on every
// request, so a test changes what "upstream" serves by rewriting that file:
//   node _stub-mcp-live.mjs <state.json> [<marker file>]
// state: { instructions, tools, pageSize, noise, noToolsCapability, exitOnStart,
//          silent, listError, ping, initError, endless, stubborn, pidFile, envFile }
// `listError` that is not a string is sent as the error's `message` as it is.
// `envFile` is where the stub writes the environment variables it was started
// with, so a test can check what a server gets to read.
// `stubborn` ignores SIGTERM and stays alive after stdin closes; `pidFile` is
// where the stub writes its pid, so a test can check it is really gone.
// The marker file, when given, is created at start: proof the stub was launched.
import fs from 'node:fs';
import readline from 'node:readline';

const [stateFile, marker] = process.argv.slice(2);
const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (marker) fs.writeFileSync(marker, 'started');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (state().pidFile) fs.writeFileSync(state().pidFile, String(process.pid));
if (state().envFile) fs.writeFileSync(state().envFile, JSON.stringify(process.env));
if (state().stubborn) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
if (state().exitOnStart) { process.stderr.write('stub: MISSING_API_KEY is not set\n'); process.exit(3); }

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const s = state();
  if (s.silent) return;
  if (m.method === 'initialize') {
    if (s.noise) process.stdout.write('stub starting up, this line is not JSON\n');
    if (s.initError) { send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: s.initError } }); return; }
    if (s.ping) send({ jsonrpc: '2.0', id: 'srv-1', method: 'ping' });
    send({ jsonrpc: '2.0', id: m.id, result: {
      protocolVersion: m.params.protocolVersion,
      capabilities: s.noToolsCapability ? {} : { tools: {} },
      serverInfo: { name: 'stub', version: '1.0.0' },
      ...(s.instructions !== undefined ? { instructions: s.instructions } : {}),
    } });
  } else if (m.method === 'tools/list') {
    if (s.listError) { send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: s.listError } }); return; }
    const tools = s.tools || [];
    const size = s.pageSize || tools.length || 1;
    const from = m.params && m.params.cursor ? Number(m.params.cursor) : 0;
    const next = from + size < tools.length ? String(from + size) : undefined;
    send({ jsonrpc: '2.0', id: m.id, result: { tools: tools.slice(from, from + size), ...(s.endless ? { nextCursor: String(from) } : next ? { nextCursor: next } : {}) } });
  } else if (m.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'called ' + m.params.name }] } });
  } else if (m.id != null && m.method) {
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
