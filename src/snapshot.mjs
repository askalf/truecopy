// Capture what a live stdio MCP server puts in front of the model: the
// `instructions` it returns from `initialize` and every tool it lists. The
// result is a manifest, the same shape `truecopy add` already pins, so a server
// can be vetted from the command that launches it instead of from a JSON file
// somebody had to write by hand.
//
// This is the one place truecopy speaks MCP as a client. It starts the command
// it is given and nothing else, with no shell, and it opens no network
// connection of its own. Whatever the server prints is untrusted: the capture is
// bounded in time, bytes and pages, and anything that is not a well-formed reply
// fails the capture instead of being guessed at.
import { spawn, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { isSigningKeyName, signingKeyInEnv, SIGNING_KEY_ENV } from './sign.mjs';

export const CAPTURE_PROTOCOL = '2025-06-18';
export const DEFAULT_CAPTURE_TIMEOUT_MS = 60_000;   // room for a cold `npx` fetch of the server
const MAX_BYTES = 16 * 1024 * 1024;                 // a tool list is kilobytes; this is a hostile-server bound
const MAX_PAGES = 200;
const STOP_GRACE_MS = 2000;                         // how long a server gets to exit by itself once its stdin closes
const POSIX = process.platform !== 'win32';

// Why no server is started from a process that has the signing key in its
// environment. A server is somebody else's code running as the same user, and
// a process can read the environment of the one that started it
// (`/proc/<pid>/environ`, and its like elsewhere). Taking the variable out of
// what the server is handed, as serverEnv does, hides it from a server that
// only looks at its own. So the key and a server never share a run: capture
// without it, and sign the written manifest in a run that starts nothing.
export const KEY_WITHIN_REACH = `${SIGNING_KEY_ENV} is set in this environment, and a server started from here could read it there, whatever is taken out of its own: `
  + 'run this without the key, then sign in a run that starts no server (truecopy add <manifest> --sign)';

// The environment a server starts in: this process's, plus the config's `env`,
// minus the signing key, whoever put it there. captureServer does not start a
// server while this process holds the key at all (KEY_WITHIN_REACH); what is
// left for this to remove is a config that sets the variable itself.
function serverEnv(extra) {
  const env = { ...process.env, ...(extra || {}) };
  for (const k of Object.keys(env)) if (isSigningKeyName(k)) delete env[k];
  return env;
}

/**
 * How a process tree is stopped by force on Windows: the program and the
 * options to run it with, for `pid`.
 * The program is Windows' own taskkill, named by where Windows keeps it. A bare
 * `taskkill` is looked up in the current directory first, and that directory is
 * the checkout whose server is being vetted. It gets the environment a server
 * gets, without the signing key and without anything the config's `env` adds.
 */
export function stopTreeCommand(pid, env = process.env) {
  const key = Object.keys(env).find((k) => /^(systemroot|windir)$/i.test(k) && path.win32.isAbsolute(String(env[k])));
  return {
    file: path.win32.join(key ? String(env[key]) : 'C:\\Windows', 'System32', 'taskkill.exe'),
    args: ['/pid', String(pid), '/T', '/F'],
    options: { stdio: 'ignore', windowsHide: true, env: serverEnv() },
  };
}

// Whether any process of the group `pgid` is still there (POSIX).
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; }
}
const signalGroup = (pgid, signal) => { try { process.kill(-pgid, signal); } catch {} };

// What a JSON-RPC error says, as text. Its `message` is whatever the server put
// there, and `String()` of an object that carries its own `toString` member throws.
function errorText(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  try { return JSON.stringify(error) ?? 'no message'; } catch { return 'no message'; }
}

/**
 * Launch a stdio MCP server, read its surface, and stop it.
 * → Promise<{ protocolVersion, serverInfo, instructions, tools }>
 * `env` is added to this process's environment, the way an MCP client does it,
 * and the signing key is taken out of the result.
 */
export function captureServer({ command, args = [], env, cwd, timeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS, clientVersion = '0.0.0' } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof command !== 'string' || !command) { reject(new Error('no server command to launch')); return; }
    if (signingKeyInEnv()) { reject(new Error(KEY_WITHIN_REACH)); return; }
    let child;
    try {
      child = spawn(command, args.map(String), {
        stdio: ['pipe', 'pipe', 'pipe'], cwd, windowsHide: true,
        env: serverEnv(env),
        // POSIX: a process group of its own, so everything the command starts can
        // be stopped with it. `npx <server>` is a wrapper, and the server it runs
        // would otherwise outlive a signal sent to the wrapper alone.
        detached: POSIX,
      });
    } catch (e) { reject(new Error(`could not start ${command}: ${e && e.message || e}`)); return; }

    const tools = [];
    let done = false, bytes = 0, pages = 0, init = null, stderrTail = '', nextId = 1;
    const pending = new Map(); // request id → what the reply is for

    const rl = readline.createInterface({ input: child.stdout });
    let exited = false;
    child.once('exit', () => { exited = true; });
    // If this process is stopped mid-capture, the group goes with it: it is not
    // in the terminal's foreground group any more, so Ctrl-C alone would miss it.
    const pgid = POSIX ? child.pid : undefined;
    const onExit = () => { if (pgid !== undefined) signalGroup(pgid, 'SIGKILL'); };
    const onSignal = (signal) => {
      onExit();
      unhook();
      // With no other listener the default action applies again: deliver it.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const unhook = () => { process.removeListener('exit', onExit); for (const s of SIGNALS) process.removeListener(s, onSignal); };
    if (pgid !== undefined) { process.once('exit', onExit); for (const s of SIGNALS) process.on(s, onSignal); }

    // The promise settles only once the server is gone. A caller that exits right
    // after a capture must not leave a process behind, and one that ignores a
    // polite stop would otherwise outlive the capture that started it.
    //   everywhere: close stdin, which is how a stdio server is told to stop
    //   POSIX:      SIGTERM to the whole group at once, SIGKILL after the grace
    //               period, and done only when no process of the group is left,
    //               whether or not the one that was spawned has exited
    //   Windows:    nothing more until the grace period ends (there is no gentle
    //               signal, and killing only `cmd.exe` would orphan what it
    //               started), then `taskkill /T /F` on the whole tree. That walks
    //               the tree from the spawned process, so a wrapper that exits
    //               ahead of a server which ignores its stdin closing is the one
    //               case it cannot reach.
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rl.close();
      for (const s of [child.stdout, child.stderr]) { try { s.destroy(); } catch {} }
      let settled = false, force = null, giveUp = null, poll = null;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(force); clearTimeout(giveUp); clearInterval(poll);
        unhook();
        if (err) reject(err); else resolve(value);
      };
      if (child.pid === undefined) { settle(); return; }
      const gone = () => exited && (pgid === undefined || !groupAlive(pgid));
      if (gone()) { settle(); return; }
      try { child.stdin.end(); } catch {}
      if (pgid !== undefined) {
        signalGroup(pgid, 'SIGTERM');
        poll = setInterval(() => { if (gone()) settle(); }, 25);
      } else child.once('exit', settle);
      force = setTimeout(() => {
        try {
          if (pgid !== undefined) signalGroup(pgid, 'SIGKILL');
          else { const stop = stopTreeCommand(child.pid); spawnSync(stop.file, stop.args, stop.options); }
        } catch {}
      }, STOP_GRACE_MS);
      giveUp = setTimeout(settle, STOP_GRACE_MS * 2);   // never hang on a process that cannot be reaped
    };
    // What the server wrote to stderr is usually the whole explanation (a missing
    // API key, a bad path), so the last of it rides along with the failure.
    const fail = (message) => {
      const tail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
      finish(new Error(tail ? `${message} (server stderr: ${tail})` : message));
    };
    const timer = setTimeout(() => fail(`the server did not list its tools within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`}`), timeoutMs);

    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    const request = (method, params, what) => {
      const id = nextId++;
      pending.set(id, what);
      send({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    };
    const listTools = (cursor) => request('tools/list', cursor === undefined ? undefined : { cursor }, 'tools');
    const complete = () => finish(null, {
      protocolVersion: typeof init.protocolVersion === 'string' ? init.protocolVersion : null,
      serverInfo: init.serverInfo && typeof init.serverInfo === 'object' ? init.serverInfo : null,
      instructions: typeof init.instructions === 'string' ? init.instructions : null,
      tools,
    });

    child.on('error', (e) => {
      const hint = e && e.code === 'ENOENT' && process.platform === 'win32'
        ? ' (on Windows, launch a .cmd shim such as npx through cmd: cmd /c npx ...)' : '';
      fail(`could not start ${command}: ${e && e.message || e}${hint}`);
    });
    // `close`, not `exit`: it fires once stdout has been read to the end, so a
    // server that answers and exits at once is not reported as having said nothing.
    child.on('close', (code, signal) => setImmediate(() => fail(`the server exited (${signal || `code ${code}`}) before it listed its tools`)));
    child.stdin.on('error', () => {});   // EPIPE when the server is already gone; `close` reports that
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });
    child.stdout.on('data', (d) => {
      bytes += d.length;
      if (bytes > MAX_BYTES) fail(`the server sent more than ${MAX_BYTES / (1024 * 1024)} MiB before it finished listing its tools`);
    });

    rl.on('line', (line) => {
      if (done || !line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }   // log output on stdout is not a reply
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

      // The server asking the client something. No capability was offered, so
      // only a ping is answered; anything else is told there is no such method.
      if (typeof msg.method === 'string') {
        if (msg.id === undefined || msg.id === null) return;
        if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
        else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
        return;
      }

      const what = pending.get(msg.id);
      if (!what) return;
      pending.delete(msg.id);
      if (msg.error) { fail(`the server refused ${what === 'init' ? 'initialize' : 'tools/list'}: ${errorText(msg.error).slice(0, 300)}`); return; }
      const result = msg.result;
      if (!result || typeof result !== 'object' || Array.isArray(result)) { fail(`the server's ${what === 'init' ? 'initialize' : 'tools/list'} reply has no result object`); return; }

      if (what === 'init') {
        // The gate removes instructions that are not a string. A capture that
        // quietly ignored them would call a server fine that the gate does not.
        if (result.instructions !== undefined && result.instructions !== null && typeof result.instructions !== 'string') { fail("the server's instructions are not a string"); return; }
        init = result;
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        // A server that declares no tools capability has no tools to list.
        const caps = result.capabilities;
        if (caps && typeof caps === 'object' && !Array.isArray(caps) && !Object.hasOwn(caps, 'tools')) { complete(); return; }
        listTools();
        return;
      }

      if (!Array.isArray(result.tools)) { fail('the server answered tools/list without a tools array'); return; }
      for (const t of result.tools) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) { fail('the server listed a tool that is not an object'); return; }
        tools.push(t);
      }
      pages++;
      const cursor = result.nextCursor;
      if (typeof cursor !== 'string' || !cursor) { complete(); return; }
      if (pages >= MAX_PAGES) { fail(`the server paged tools/list past ${MAX_PAGES} pages`); return; }
      listTools(cursor);
    });

    request('initialize', {
      protocolVersion: CAPTURE_PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'truecopy', version: clientVersion },
    }, 'init');
  });
}

// A name that is not a string sorts as its JSON text: `String()` of an object
// with a `toString` member of its own throws, and a server chooses its tools.
const toolName = (t) => (typeof t.name === 'string' ? t.name : JSON.stringify(t.name ?? '') ?? '');

/**
 * Turn a capture into the manifest that gets written and pinned.
 *
 * It holds what the model reads and nothing else: the server's name, its
 * `instructions`, its tools. That is exactly the surface the runtime gate
 * enforces, so "the live server drifted from this manifest" and "the gate would
 * drop something" are the same statement.
 *
 * The launch command itself is left out on purpose. `npx -y <package>` is how
 * most servers start, and the scan of a manifest's launch fields rates that as
 * a finding, so recording it would refuse nearly every real server at pin time;
 * and a launch line, like a server's `env`, is where credentials end up. A
 * manifest written by hand can still carry `command` and `args`, and they are
 * hashed and scanned as before.
 *
 * Tools are sorted by name (ties keep the server's order), so a server that
 * lists the same tools in a different order on the next run is the same
 * manifest, not a drift with nothing to show for it.
 *
 * `launchSha256`, when given, pins how the server is launched without writing
 * the launch down: see launchSha256 in mcp-config.mjs.
 */
export function buildManifest({ name, capture, launchSha256 = null }) {
  const tools = capture.tools
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const x = toolName(a.t), y = toolName(b.t);
      return x < y ? -1 : x > y ? 1 : a.i - b.i;
    })
    .map(({ t }) => t);
  return {
    name,
    ...(launchSha256 ? { launchSha256 } : {}),
    ...(typeof capture.instructions === 'string' && capture.instructions ? { instructions: capture.instructions } : {}),
    tools,
  };
}
