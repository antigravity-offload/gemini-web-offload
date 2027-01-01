#!/usr/bin/env node
import fs from 'node:fs';
import { getOrCreateBridgeToken } from '../mcp/token-store.mjs';

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.GEMINI_WEB_BRIDGE_PORT || 19223);

function parseArgs(argv) {
  const out = {
    status: false,
    probeDom: false,
    newChat: false,
    prompt: '',
    promptFile: '',
    model: '',
    outputPath: '',
    imagePaths: [],
    timeoutMs: 300000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--status') out.status = true;
    else if (a === '--probeDom') out.probeDom = true;
    else if (a === '--newChat') out.newChat = true;
    else if (a === '--prompt') out.prompt = argv[++i] || '';
    else if (a === '--promptFile') out.promptFile = argv[++i] || '';
    else if (a === '--model') out.model = argv[++i] || '';
    else if (a === '--outputPath') out.outputPath = argv[++i] || '';
    else if (a === '--image' || a === '--imagePath' || a === '--file' || a === '--filePath') {
      const p = argv[++i];
      if (p) out.imagePaths.push(p);
    } else if (a === '--images' || a === '--files') {
      const raw = argv[++i] || '';
      for (const p of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        out.imagePaths.push(p);
      }
    } else if (a === '--timeoutMs') out.timeoutMs = Number(argv[++i] || 300000);
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage:',
          '  node scripts/ask.mjs --status [--probeDom]',
          '  node scripts/ask.mjs --prompt "..." [--newChat] [--image "/abs/img.png"] [--outputPath "/abs/path.md"] [--timeoutMs 300000]',
          '  node scripts/ask.mjs --promptFile "/abs/prompt.txt" [--newChat] [--image "/abs/img.png"] [--outputPath "/abs/path.md"]',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return out;
}

async function rpc(tool, args) {
  const token = getOrCreateBridgeToken();
  const resp = await fetch(`http://${BRIDGE_HOST}:${BRIDGE_PORT}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-token': token,
    },
    body: JSON.stringify({ tool, args }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data.result;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.status) {
    const res = await rpc('get_gemini_web_status', { probeDom: opts.probeDom });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  let prompt = opts.prompt;
  if (!prompt && opts.promptFile) {
    prompt = fs.readFileSync(opts.promptFile, 'utf8');
  }
  if (!prompt || !prompt.trim()) {
    throw new Error('Provide --prompt "..." or --promptFile <path> (or --status).');
  }

  const res = await rpc('ask_gemini_web', {
    prompt,
    model: opts.model || undefined,
    newChat: opts.newChat,
    imagePaths: opts.imagePaths.length > 0 ? opts.imagePaths : undefined,
    outputPath: opts.outputPath || undefined,
    timeoutMs: opts.timeoutMs,
  });
  console.log(JSON.stringify(res, null, 2));
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
