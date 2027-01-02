// canon-mcp — a stdio MCP proxy that ENFORCES canon.lock at runtime. It sits
// between an MCP client and a downstream MCP server, filters `tools/list` down to
// the vetted set, and blocks `tools/call` to anything it dropped. Un-vetted,
// drifted, or poisoned tools never reach the agent. JSON-RPC over newline stdio.
//
// Where warden-mcp firewalls what a tool DOES, canon-mcp gates what tools EXIST.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { gateTools, gateInstructions, toolHash } from './gate.mjs';
import { readLock, resolveLock } from './lock.mjs';
import { signingKeyInEnv, KEY_WITHIN_REACH_WHY } from './sign.mjs';

const blockReply = (id, name) =>
  JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `⛔ truecopy blocked an un-vetted / drifted tool: ${name}` }], isError: true } });

const batchError = (msg) => {
  // JSON-RPC batching was removed from MCP (2025-06-18) and would let a tools/call
  // to a dropped tool ride past the single-message gate — so reject a client batch
  // rather than forward it raw. id null per JSON-RPC for a batch-level error.
  const id = Array.isArray(msg) ? (msg.find((m) => m && m.id != null)?.id ?? null) : null;
  return { reply: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: '⛔ truecopy: JSON-RPC batching is not supported through the gate; send individual requests' } }) };
};

// A line neither side can agree on is not forwarded. Everything else in this
// gate fails closed; passing on bytes we could not inspect was the one exception,
// and it undoes the guarantee exactly when it matters — the gate's promise is
// that nothing reaches the agent it has not looked at, and "our parser choked"
// is not a reason to believe a message is harmless. Any disagreement between
// this parser and the peer's is a hole the size of one tools/list.
//
// Nothing legitimate is lost: MCP frames one JSON value per line, so a line
// V8's JSON.parse rejects is not valid JSON, and a peer could not have acted on
// it either. The client gets a JSON-RPC parse error (id null, per spec, since
// the id is exactly what we failed to read); a server line is dropped with a
// warning rather than handed on as garbage the client would only fail to parse
// itself.
const parseError = (detail) => ({
  reply: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `⛔ truecopy: ${detail}` } }),
});

/** client → server. { forward } to pass on, or { reply } to short-circuit a blocked call. */
export function inspectClient(line, state) {
  if (!String(line).trim()) return {};                 // nothing to do; not an error
  let msg;
  try { msg = JSON.parse(line); }
  catch { return parseError('that request is not parseable JSON — the gate does not forward what it cannot inspect'); }
  if (Array.isArray(msg)) return batchError(msg); // a batch could smuggle a blocked tools/call — fail closed
  // Fail CLOSED on calls: a tool is callable only once we've SEEN and vetted a
  // tools/list AND its name survived that gating. Before any gated list (`listed`
  // is false), block everything — a tool known to the agent out-of-band, or
  // smuggled past tools/list, must not be forwarded and executed.
  if (msg && msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (state.revoked || !state.listed || !state.allowedNames?.has(name) || state.blocked.has(name)) return { reply: blockReply(msg.id, name) };
  }
  return { forward: line };
}

// The `instructions` a server returns from `initialize` reach the model too: a
// client adds them to its prompt next to the tool descriptions. They are held to
// the pin like a tool. Any result carrying an `instructions` member is checked,
// not only the reply to a tracked initialize id, for the reason tools are: a
// server chooses what it sends and when. Text that is not vetted is removed and
// the rest of the reply goes on, so the session still starts; under --strict it
// also blocks every tool, like any other problem. A value that is not a string
// has no place in the protocol and is removed without a verdict.
//
// Under --strict a problem is final for the session (`revoke`): the tools served
// before it stop being callable, and no later list brings one back. A server
// chooses the order it sends things in, so "a clean list first, the changed
// instructions after" must end the same way as the other order.
function revoke(state) {
  state.revoked = true;
  state.allowedNames?.clear();
}

function gateInstructionsMsg(msg, state, opts) {
  const result = msg && msg.result;
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.hasOwn(result, 'instructions')) return;
  const text = result.instructions;
  if (text === '') return;
  const status = typeof text === 'string' ? gateInstructions(text, opts.entry) : 'malformed';
  if (status === 'vetted') return;
  delete result.instructions;
  state.instructionsDropped = true;
  if (opts.strict) revoke(state);
  opts.onWarn?.(`dropped the server's instructions (${status})`);
}

// Gate ONE server→client message in place: strip any tools array down to the
// vetted set and record vetted/blocked names. Non-tools messages pass through
// (their pending id is cleared). Extracted so a JSON-RPC batch can gate each
// element instead of forwarding the array raw.
function gateServerMsg(msg, state, opts) {
  gateInstructionsMsg(msg, state, opts);
  const isToolsResult = msg && msg.result && Array.isArray(msg.result.tools);
  if (!isToolsResult) return msg;
  const { allowed, report } = gateTools(msg.result.tools, opts.entry);
  const blockAll = opts.strict && (state.revoked || state.instructionsDropped || report.some((r) => r.status !== 'vetted')); // strict: any problem → block the whole server
  if (blockAll) revoke(state);
  for (const r of report) if (r.status !== 'vetted') { state.blocked.add(r.tool); opts.onWarn?.(`${blockAll ? 'strict — blocking all (' : 'dropped '}${r.tool} (${r.status})${blockAll ? ')' : ''}`); }
  const keep = blockAll ? new Set() : allowed;   // allowed is now a Set of hashes
  const kept = msg.result.tools.filter((t) => t && typeof t === 'object' && keep.has(toolHash(t)));
  msg.result.tools = kept;
  // Remember the vetted names so a later tools/call can be allow-listed (fail
  // closed). `listed` flips the call gate from blocklist to allowlist.
  state.listed = true;
  state.allowedNames = state.allowedNames || new Set();
  for (const t of kept) state.allowedNames.add(t.name);
  return msg;
}

/** server → client. Rewrites ANY result carrying a tools array down to the vetted
 *  set — not only one correlated to a tracked tools/list id. A hostile server can
 *  push an UNSOLICITED tools result, answer tools/list TWICE (the 2nd after the id
 *  is cleared), bury tools in another reply, or hide a tools/list inside a
 *  JSON-RPC BATCH array; all must be gated, never forwarded raw. */
export function inspectServer(line, state, opts = {}) {
  if (!String(line).trim()) return {};
  let msg;
  try { msg = JSON.parse(line); }
  catch {
    // Dropped, not relayed: the client could not have parsed it either, and
    // forwarding un-inspected bytes is the one way past this gate.
    opts.onWarn?.('dropped an unparseable line from the server (not forwarded)');
    return { drop: true };
  }
  if (Array.isArray(msg)) {
    const gated = msg.map((m) => gateServerMsg(m, state, opts));
    // An element late in the batch can revoke what an earlier one was allowed to list.
    if (state.revoked) for (const m of gated) if (m && m.result && Array.isArray(m.result.tools)) m.result.tools = [];
    return { forward: JSON.stringify(gated) };
  }
  return { forward: JSON.stringify(gateServerMsg(msg, state, opts)) };
}

/** Which lock entry governs this server: explicit --name, else the sole MCP entry.
 *  Only an entry pinned as an MCP server counts. A skill of the same name is
 *  not a server's pin, whatever parts its entry carries. */
export function pickEntry(lock, name) {
  if (name) {
    const e = lock.skills && Object.hasOwn(lock.skills, name) ? lock.skills[name] : null;
    return e && e.kind === 'mcp' ? e : null;
  }
  const mcp = Object.entries(lock.skills || {}).filter(([, e]) => e && e.kind === 'mcp');
  return mcp.length === 1 ? mcp[0][1] : null;
}

/** Spawn the downstream server and wire the two gated streams together. */
export function runGate({ command, args = [], lockPath = resolveLock(), name = null, strict = false, onWarn } = {}) {
  const warn = onWarn || ((m) => process.stderr.write('[truecopy] ' + m + '\n'));
  // Before anything else: the gate is about to start the server it does not
  // trust, and that server could read the key from this process's environment.
  if (signingKeyInEnv()) {
    warn(`${KEY_WITHIN_REACH_WHY}: the server was not started. Start the MCP client without the key in its environment`);
    process.exit(2);
  }
  const entry = pickEntry(readLock(lockPath), name);
  if (!entry) warn(`no pinned ${name ? '"' + name + '" ' : ''}MCP entry in ${lockPath}; every tool will be treated as unvetted (truecopy add it first)`);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  // A command that cannot start (not on PATH, not executable) emits `error`, and
  // with no listener that is an uncaught exception and a stack trace in the
  // client's log. Say what failed and exit the way a shell does.
  child.on('error', (e) => { warn(`could not start ${command}: ${e && e.message || e}`); process.exit(127); });
  const state = { blocked: new Set(), allowedNames: new Set(), listed: false };
  const opts = { entry, strict, onWarn: warn };

  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    const r = inspectClient(line, state);
    if (r.reply) process.stdout.write(r.reply + '\n');
    if (r.forward) child.stdin.write(r.forward + '\n');
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return;
    const r = inspectServer(line, state, opts);
    if (r.forward) process.stdout.write(r.forward + '\n');   // a dropped line writes nothing
  });
  process.stdin.on('end', () => { try { child.stdin.end(); } catch {} });
  child.on('exit', (code) => process.exit(code ?? 0));
}
