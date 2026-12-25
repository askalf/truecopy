// A launcher in front of the stub server, the way `npx <server>` is in front of
// a real one (outside test/ so the test runner does not load it):
//   node _stub-mcp-wrapper.mjs <state.json> [<marker file>]
// It starts the stub with its own stdio and exits at once when told to stop,
// without waiting for the server it started. A capture that only watched the
// process it spawned would call that server gone.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), '_stub-mcp-live.mjs');
const child = spawn(process.execPath, [stub, ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
process.on('SIGTERM', () => process.exit(0));
