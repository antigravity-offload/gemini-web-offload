import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOrCreateBridgeToken } from '../mcp/token-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TEST_PORT = 19323;

function encodeClientFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = 0x80 | len;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function connectRawWs(port) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ext',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      resolve({ socket, head });
    });
    req.on('error', reject);
    req.end();
  });
}

function sendJsonRpc(child, obj) {
  child.stdin.write(`${JSON.stringify(obj)}\n`);
}

function readNextJsonRpc(child, targetId, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      child.stdout.off('data', onData);
      reject(new Error(`Timed out waiting for JSON-RPC response id=${targetId}`));
    }, timeoutMs);

    function onData(chunk) {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === targetId) {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            resolve(msg);
            return;
          }
        } catch {
          // ignore
        }
      }
    }
    child.stdout.on('data', onData);
  });
}

async function waitForHealth(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      if (resp.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Bridge /health did not become ready');
}

async function main() {
  const token = getOrCreateBridgeToken();
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    env: { ...process.env, GEMINI_WEB_BRIDGE_PORT: String(TEST_PORT) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let socket = null;
  try {
    await waitForHealth(TEST_PORT);

    // 1. MCP initialize & tools/list
    sendJsonRpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const initRes = await readNextJsonRpc(child, 1);
    assert.equal(initRes.result?.serverInfo?.name, 'gemini-web-offload-bridge');

    sendJsonRpc(child, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await readNextJsonRpc(child, 2);
    const names = listRes.result.tools.map((t) => t.name);
    assert.ok(names.includes('ask_gemini_web'));
    assert.ok(names.includes('get_gemini_web_status'));

    // 2. Connect mock extension over Node 20-compatible raw WebSocket
    const conn = await connectRawWs(TEST_PORT);
    socket = conn.socket;
    socket.write(encodeClientFrame(JSON.stringify({ type: 'hello', version: '1.0.0', paused: false })));
    await new Promise((r) => setTimeout(r, 150));

    // 3. Respond to status request from server
    socket.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      const idx = str.indexOf('{');
      if (idx === -1) return;
      try {
        const msg = JSON.parse(str.slice(idx));
        if (msg.type === 'request' && msg.action === 'status') {
          socket.write(
            encodeClientFrame(
              JSON.stringify({
                type: 'response',
                id: msg.id,
                ok: true,
                result: { inputReady: true, sendReady: true, generating: false, responseCount: 0 },
              }),
            ),
          );
        }
      } catch {
        // ignore partial frame in mock
      }
    });

    const rpcResp = await fetch(`http://127.0.0.1:${TEST_PORT}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-token': token },
      body: JSON.stringify({ tool: 'get_gemini_web_status', args: { probeDom: true } }),
    });
    const rpcJson = await rpcResp.json();
    assert.equal(rpcJson.ok, true);
    assert.equal(rpcJson.result.extensionConnected, true);
    assert.equal(rpcJson.result.inputReady, true);

    console.log('ALL CHECKS PASSED: Node 20+ MCP handshake, WebSocket bridge, and RPC status verified.');
  } finally {
    if (socket) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    child.kill();
  }
}

main().catch((err) => {
  console.error('CHECK FAILED:', err);
  process.exit(1);
});
