# Gemini Web Offload Rules

## 1. Auto-Routing Policy (When to Use `ask_gemini_web`)

Route a request to **Gemini Web** (`gemini.google.com`) via `ask_gemini_web` when:
- The user explicitly asks to use Gemini Web / 网页端 / 外脑; OR
- The request is **purely informational and needs no local workspace context**, such as:
  - Open-ended technical Q&A, concept explanations, or tech-stack comparisons
  - Web research, brainstorming, copywriting, or drafting non-repo text
  - Summarizing text/prompts that the user already pasted into chat

Keep tasks **local in Antigravity** (do NOT offload) when:
- The task reads, searches, edits, or creates files in the local workspace
- The task runs terminal commands, builds, tests, git operations, or browser automation
- The task needs quick 1–2 line factual clarifications or depends heavily on recent local conversation context

## 2. Calling Convention & Default Model

- Default target model on Gemini Web: **Neon High** (when `model` is omitted, pass/select Neon High if available in the page's model picker).
- If `ask_gemini_web` is not enabled in the current session's MCP tool list, automatically fall back to running the plugin's local bridge CLI:
  - macOS / Linux: `node "$HOME/.gemini/config/plugins/gemini-web-offload/scripts/ask.mjs" --prompt "..." [--newChat] [--outputPath "/abs/path.md"]`
  - Windows PowerShell: `node "$env:USERPROFILE\.gemini\config\plugins\gemini-web-offload\scripts\ask.mjs" --prompt "..." [--newChat] [--outputPath "C:\abs\path.md"]`
  (or pass `--status --probeDom` to inspect connectivity and live DOM selectors).
- Use `newChat: true` for independent queries and `newChat: false` to continue the current conversation.

## 3. Diagnostics

- If `extensionConnected: false`, guide the user to load `~/.gemini/config/plugins/gemini-web-offload/extension` in `edge://extensions` (or `chrome://extensions`) with Developer mode enabled, open `https://gemini.google.com/app`, and verify the green **`Gemini Web 外脑 · 就绪`** island at the bottom-left corner.
- Never attempt to bypass login or CAPTCHA.
