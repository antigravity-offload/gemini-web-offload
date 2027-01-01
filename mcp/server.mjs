import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { acceptWebSocketUpgrade } from './ws-server.mjs';
import { getOrCreateBridgeToken } from './token-store.mjs';

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.GEMINI_WEB_BRIDGE_PORT || 19223);
const BRIDGE_TOKEN = getOrCreateBridgeToken();

const SERVER_INFO = {
  name: 'gemini-web-offload-bridge',
  version: '1.0.0',
};

const DEFAULT_MODEL = process.env.GEMINI_WEB_DEFAULT_MODEL || 'Neon High';

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.java': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.sql': 'text/plain',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.patch': 'text/plain',
  '.diff': 'text/plain',
  '.log': 'text/plain',
  '.sh': 'text/plain',
  '.ps1': 'text/plain',
  '.bat': 'text/plain',
  '.py': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.css': 'text/css',
  '.html': 'text/html',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.properties': 'text/plain',
  '.svg': 'image/svg+xml',
};

function loadLocalImages(imagePaths) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
  const out = [];
  for (const rawPath of imagePaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const resolved = path.resolve(rawPath.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`Image file not found: ${resolved}`);
    }
    const ext = path.extname(resolved).toLowerCase();
    const mimeType = EXT_TO_MIME[ext] || 'text/plain';
    const buf = fs.readFileSync(resolved);
    out.push({
      name: path.basename(resolved),
      mimeType,
      base64: buf.toString('base64'),
    });
  }
  return out;
}

const TOOLS = [
  {
    name: 'get_gemini_web_status',
    description:
      'Check whether the Gemini Web Edge/Chrome extension is connected, whether a gemini.google.com tab is open, and optionally probe live DOM selectors.',
    inputSchema: {
      type: 'object',
      properties: {
        probeDom: {
          type: 'boolean',
          description: 'When true, return live DOM control info from the Gemini Web tab.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ask_gemini_web',
    description:
      'Send a prompt to your logged-in Gemini Web tab (gemini.google.com) via the local browser extension and return the response text/markdown. Optionally save the response to outputPath.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The prompt to send to Gemini Web.',
        },
        model: {
          type: 'string',
          description: 'Optional target model label in Gemini Web mode picker (default: "Neon High").',
          default: DEFAULT_MODEL,
        },
        newChat: {
          type: 'boolean',
          description: 'If true, navigate to a fresh chat before sending.',
          default: false,
        },
        outputPath: {
          type: 'string',
          description: 'Optional absolute path to write the response text/markdown to disk.',
        },
        imagePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local absolute file paths of images to upload/attach to the Gemini Web prompt.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Maximum time in milliseconds to wait for Gemini response (default 300000).',
          default: 300000,
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
];

let activeExtWs = null;
let extMeta = {
  version: null,
  paused: false,
  connectedAt: null,
};
let reqCounter = 0;
const pending = new Map();
let isBridgeOwner = false;

function logErr(msg) {
  process.stderr.write(`[gemini-web-offload] ${msg}\n`);
}

function sendExtRequest(action, payload = {}, timeoutMs = 300000) {
  if (!activeExtWs || activeExtWs.closed) {
    return Promise.reject(
      new Error(
        'Gemini Web browser extension is not connected (extensionConnected: false). Load extension/ in edge://extensions and open https://gemini.google.com/app.',
      ),
    );
  }
  const id = `gw_${Date.now()}_${++reqCounter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for extension response to "${action}" (${timeoutMs}ms).`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      activeExtWs.sendText(JSON.stringify({ type: 'request', id, action, payload }));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err);
    }
  });
}

async function handleToolLocal(name, args = {}) {
  if (name === 'get_gemini_web_status') {
    if (!activeExtWs || activeExtWs.closed) {
      return {
        extensionConnected: false,
        bridgePort: BRIDGE_PORT,
        paused: false,
        geminiTabOpen: false,
      };
    }
    const tabStatus = await sendExtRequest(
      'status',
      { probeDom: Boolean(args.probeDom) },
      15000,
    ).catch((err) => ({
      error: err?.message || String(err),
      geminiTabOpen: false,
    }));
    return {
      extensionConnected: true,
      extensionVersion: extMeta.version,
      bridgePort: BRIDGE_PORT,
      paused: Boolean(extMeta.paused || tabStatus?.paused),
      ...tabStatus,
    };
  }

  if (name === 'ask_gemini_web') {
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    if (!prompt.trim()) {
      throw new Error('prompt must be a non-empty string.');
    }
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 300000, 10000), 600000);
    const combinedPaths = [
      ...(Array.isArray(args.imagePaths) ? args.imagePaths : []),
      ...(Array.isArray(args.filePaths) ? args.filePaths : []),
    ];
    const images = loadLocalImages(combinedPaths);
    const res = await sendExtRequest(
      'ask_gemini',
      {
        prompt,
        model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : DEFAULT_MODEL,
        newChat: Boolean(args.newChat),
        images,
        timeoutMs,
      },
      timeoutMs + 25000,
    );

    if (args.outputPath && typeof args.outputPath === 'string') {
      const resolved = path.resolve(args.outputPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, String(res?.text ?? ''), 'utf8');
      return { ...res, savedTo: resolved };
    }
    return res;
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function callTool(name, args = {}) {
  if (isBridgeOwner) {
    return handleToolLocal(name, args);
  }
  const resp = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-token': BRIDGE_TOKEN,
    },
    body: JSON.stringify({ tool: name, args }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `Bridge RPC failed with HTTP ${resp.status}`);
  }
  return data.result;
}

function startBridgeServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            service: SERVER_INFO.name,
            version: SERVER_INFO.version,
            extensionConnected: Boolean(activeExtWs && !activeExtWs.closed),
            bridgePort: BRIDGE_PORT,
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/rpc') {
        const token = req.headers['x-bridge-token'];
        if (token !== BRIDGE_TOKEN) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge RPC token.' }));
          return;
        }
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024 * 1024) {
            req.destroy();
          }
        });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const result = await handleToolLocal(parsed.tool, parsed.args || {});
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    server.on('upgrade', (req, socket, head) => {
      const urlPath = (req.url || '').split('?')[0];
      if (urlPath !== '/ext') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const ws = acceptWebSocketUpgrade(req, socket, head);
      if (!ws) return;

      if (activeExtWs && !activeExtWs.closed) {
        try {
          activeExtWs.close(1000);
        } catch {
          // ignore
        }
      }
      activeExtWs = ws;
      extMeta = { version: null, paused: false, connectedAt: Date.now() };
      logErr('Extension connected over WebSocket.');

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === 'hello') {
          extMeta.version = msg.version || null;
          extMeta.paused = Boolean(msg.paused);
          return;
        }
        if (msg.type === 'state_update') {
          if (typeof msg.paused === 'boolean') extMeta.paused = msg.paused;
          return;
        }
        if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || 'Extension error'));
        }
      });

      ws.on('error', (err) => {
        logErr(`WebSocket error: ${err?.message || err}`);
      });

      ws.on('close', () => {
        if (activeExtWs === ws) {
          activeExtWs = null;
          for (const [id, entry] of pending.entries()) {
            clearTimeout(entry.timer);
            entry.reject(new Error('Extension disconnected before completing request.'));
            pending.delete(id);
          }
          logErr('Extension disconnected.');
        }
      });
    });

    server.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        isBridgeOwner = false;
        logErr(`Port ${BRIDGE_PORT} already active; proxying MCP tool calls via HTTP RPC.`);
        resolve(false);
        return;
      }
      logErr(`Bridge server error: ${err?.message || err}`);
      resolve(false);
    });

    server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
      isBridgeOwner = true;
      logErr(`Bridge listening on ws://${BRIDGE_HOST}:${BRIDGE_PORT}/ext`);
      resolve(true);
    });
  });
}

function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function startMcpStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = msg;
    if (method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }
    if (method === 'tools/list') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }
    if (method === 'tools/call') {
      try {
        const result = await callTool(params?.name, params?.arguments || {});
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        });
      } catch (err) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message || String(err) }],
          },
        });
      }
      return;
    }
    if (id !== undefined) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  });
}

await startBridgeServer();
startMcpStdio();
