---
name: gemini-web-offload
description: Send prompts to your logged-in Gemini Web tab (gemini.google.com) via the zero-dependency Edge/Chrome MV3 extension + MCP bridge (port 19223) and return the reply directly.
---

# Gemini Web Offload

Use `ask_gemini_web` (or `scripts/ask.mjs` fallback) to offload questions, summaries, and research to the user's logged-in Gemini Web browser tab.

## Quick Commands

```bash
# Check status and probe live selectors
node "$HOME/.gemini/config/plugins/gemini-web-offload/scripts/ask.mjs" --status --probeDom

# Send a prompt in a new chat
node "$HOME/.gemini/config/plugins/gemini-web-offload/scripts/ask.mjs" --prompt "Summarize the pros and cons of WebSockets vs SSE" --newChat
```
