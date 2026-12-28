# Gemini Web Offload (v1.0.0)

零外部依赖（0 npm packages）的 **Google Antigravity 原生插件 + Edge / Chrome MV3 扩展 + 本地 MCP 服务**：通过你主浏览器已登录的 **Gemini 网页版**（`gemini.google.com`）直接发提示词、等待生成完成并提取回复正文返回给 Antigravity。

与 `aistudio-image-offload`（`19224`）和 `aistudio-video-offload`（`19226`）架构完全一致：
- **零 Python / 零隧道 / 零 OAuth 配对**
- Antigravity 启动后自动监听本地端口 `127.0.0.1:19223`
- 复用 `Gemini-Bridge` 的 **Quill 编辑器逐行写入方案**（`insertText` + `insertParagraph` + `<p>` DOM 兜底），避免换行被吞
- 支持 `Node.js 20+`（含自检脚本 `scripts/check.mjs`）

## 快速安装

### 第 1 步：安装到 Antigravity

```bash
bash install.sh
```

重启一次 Antigravity（或在 Plugins 中启用 **Gemini Web Offload**）。

### 第 2 步：在 Edge / Chrome 加载扩展

1. 打开 `edge://extensions`（Chrome 用 `chrome://extensions`）→ 开启**开发者模式**。
2. 点击**加载已解压的扩展程序** → 选择：
   - macOS / Linux：`~/.gemini/config/plugins/gemini-web-offload/extension`
   - Windows：`%USERPROFILE%\.gemini\config\plugins\gemini-web-offload\extension`
3. 打开或刷新 `https://gemini.google.com/app`，看到左下角绿色 **`● Gemini Web 外脑 就绪`** 浮岛即连接成功！

## 本地 CLI 兜底与自检

```bash
# 自检（Node 20+ 兼容）
node scripts/check.mjs

# 查看扩展状态与 DOM 探测
node scripts/ask.mjs --status --probeDom

# 发送提示词并获取回复
node scripts/ask.mjs --prompt "你好，用一句话介绍自己" --newChat
```

## 端口与安全

- 本地桥接默认监听 `127.0.0.1:19223`（可通过环境变量 `GEMINI_WEB_BRIDGE_PORT` 覆盖），与 `19224`（生图）和 `19226`（视频）互不冲突。
- 本地 RPC Token 自动生成并保存在 `~/.gemini-web-offload/bridge-token`（`0600` 权限）。
- 仅操作本机已登录浏览器标签页，不逆向私有接口、不收集凭据、不绕过登录或验证码。可随时点击左下角浮岛 **「暂停」** 停止接管。按 [MIT License](LICENSE) 提供。
