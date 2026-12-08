// Minimal ACP client for the probe: one session with Flux's MCP server passed in memory, one prompt, then exit.
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const log = (o) => appendFileSync('/out/p8-acp.log', JSON.stringify(o).slice(0, 1500) + '\n');
const agy = spawn('/opt/agy/antigravity', ['acp', '--agent', 'flux'], { stdio: ['pipe', 'pipe', 'pipe'] });
agy.stderr.on('data', (d) => log({ stderr: String(d).slice(0, 400) }));
let buf = ''; let id = 0; const pending = new Map();
const send = (method, params) => new Promise((res) => { const i = ++id; pending.set(i, res); agy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
agy.stdout.on('data', (d) => {
  buf += d; let n;
  while ((n = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, n); buf = buf.slice(n + 1); if (!line.trim()) continue;
    const m = JSON.parse(line); log(m);
    if (m.id !== undefined && pending.has(m.id) && !m.method) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method === 'session/request_permission') {
      const opt = (m.params.options || []).find((o) => o.kind?.startsWith('allow')) || m.params.options?.[0];
      agy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: opt?.optionId } } }) + '\n');
    } else if (m.method && m.id !== undefined) {
      agy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported' } }) + '\n');
    }
  }
});
const init = await send('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
const s = await send('session/new', { cwd: '/work', mcpServers: [{ type: 'http', name: 'flux', url: 'http://mock:8090/mcp', headers: [{ name: 'Authorization', value: 'Bearer run-token' }] }] });
const sid = s.result?.sessionId;
const r = await send('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Call the flux_echo tool with the text hello.' }] });
log({ done: r });
agy.kill('SIGTERM'); setTimeout(() => process.exit(0), 500);
