(() => {
  const ISLAND_ID = 'agy-gemini-web-island';
  const SELECTORS = {
    input: [
      'div.ql-editor[role="textbox"][contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[aria-label="为 Gemini 输入提示"]',
      '[aria-label*="Enter a prompt"]',
      '[contenteditable="true"][role="textbox"]',
    ],
    sendBtn: [
      'button.send-button',
      'button[aria-label="发送"]',
      'button[aria-label="Send message"]',
      'button[aria-label*="Send"]',
    ],
    stopBtn: [
      'button.stop-button',
      'button[aria-label*="停止"]',
      'button[aria-label*="Stop"]',
      'button[mattooltip*="停止"]',
      'button[mattooltip*="Stop"]',
      'button:has(mat-icon[fonticon="stop"])',
      'button:has(.stop-icon)',
    ],
    modelResp: 'model-response, [data-test-id="model-response"]',
    markdownPanel: '.markdown.markdown-main-panel, .model-response-text, message-content',
  };

  let islandState = { connected: false, paused: false, busy: false };
  const jobs = new Map();

  function flushBgFrames() {
    try {
      window.dispatchEvent(new Event('__agy_flush_raf'));
    } catch {
      // ignore
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const done = () => {
        flushBgFrames();
        resolve();
      };
      try {
        chrome.runtime.sendMessage({ type: 'SW_SLEEP', ms }, () => {
          if (chrome.runtime.lastError) {
            setTimeout(done, ms);
          } else {
            done();
          }
        });
      } catch {
        setTimeout(done, ms);
      }
    });
  }

  function isVisible(el) {
    if (!el || !el.isConnected || !el.getBoundingClientRect) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
    // Fallback when tab/window is minimized or zero-sized in background
    if (window.innerWidth === 0 || window.innerHeight === 0) {
      let cur = el.parentElement;
      while (cur && cur.nodeType === 1) {
        const st = window.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    }
    return false;
  }

  function findFirstVisible(selectors) {
    for (const sel of selectors) {
      const list = document.querySelectorAll(sel);
      for (const el of list) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function getResponses() {
    return Array.from(document.querySelectorAll(SELECTORS.modelResp));
  }

  function extractResponseText(respEl) {
    if (!respEl) return '';
    const panel = respEl.querySelector(SELECTORS.markdownPanel) || respEl;
    return String(panel.innerText || panel.textContent || '').trim();
  }

  function makeInputEvent(type, inputType, data) {
    try {
      return new InputEvent(type, {
        inputType,
        data: data ?? null,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
    } catch {
      return new Event(type, { bubbles: true, cancelable: true });
    }
  }

  function getEditorPlainText(editor) {
    return String(editor.innerText || editor.textContent || '').replace(/[\u200b-\u200d\ufeff]/g, '');
  }

  function moveCaretToEnd(editor) {
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // Borrowed from Gemini-Bridge: clear draft cleanly, then insert line-by-line
  // with execCommand('insertText') + execCommand('insertParagraph') verifying
  // actual length/block changes so Quill never drops lines or newlines.
  function fillQuillEditor(editor, prompt) {
    editor.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
    }

    if (typeof document.execCommand === 'function') {
      try {
        document.execCommand('delete', false);
      } catch {
        // ignore
      }
      if (getEditorPlainText(editor).trim().length > 0) {
        try {
          document.execCommand('selectAll', false);
          document.execCommand('delete', false);
        } catch {
          // ignore
        }
      }
    }

    const normalized = String(prompt).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    // Fast path for long prompts (>20 lines): batch insert via DocumentFragment instead of N execCommand loops
    if (lines.length > 20 || normalized.length > 2000) {
      editor.textContent = '';
      const frag = document.createDocumentFragment();
      for (let i = 0; i < lines.length; i += 1) {
        const p = document.createElement('p');
        if (lines[i].length > 0) p.textContent = lines[i];
        else p.appendChild(document.createElement('br'));
        frag.appendChild(p);
      }
      editor.appendChild(frag);
      moveCaretToEnd(editor);
      editor.dispatchEvent(makeInputEvent('input', 'insertFromPaste', normalized));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
      return getEditorPlainText(editor);
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.length > 0) {
        let inserted = false;
        if (typeof document.execCommand === 'function') {
          try {
            const beforeLen = getEditorPlainText(editor).length;
            if (document.execCommand('insertText', false, line)) {
              inserted = getEditorPlainText(editor).length > beforeLen;
            }
          } catch {
            inserted = false;
          }
        }
        if (!inserted) {
          const target = editor.lastElementChild || editor;
          if (target.firstChild && target.firstChild.nodeType === 1 && target.firstChild.tagName === 'BR') {
            target.firstChild.remove();
          }
          target.appendChild(document.createTextNode(line));
          moveCaretToEnd(editor);
        }
      }
      if (i < lines.length - 1) {
        // Use insertLineBreak instead of insertParagraph: Gemini Web's Quill
        // editor can treat insertParagraph like pressing Enter and submit early.
        const beforeBlocks = editor.children.length;
        const beforeTextLen = getEditorPlainText(editor).length;
        let broke = false;
        if (typeof document.execCommand === 'function') {
          try {
            broke = Boolean(document.execCommand('insertLineBreak', false));
          } catch {
            broke = false;
          }
        }
        if (
          !broke ||
          (editor.children.length <= beforeBlocks && getEditorPlainText(editor).length <= beforeTextLen)
        ) {
          const p = document.createElement('p');
          if (!lines[i + 1]) p.appendChild(document.createElement('br'));
          editor.appendChild(p);
          moveCaretToEnd(editor);
        }
      }
    }

    editor.dispatchEvent(makeInputEvent('input', 'insertText', prompt));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return getEditorPlainText(editor);
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function inferMimeFromName(name, fallbackMime) {
    const lower = String(name || '').toLowerCase();
    if (lower.endsWith('.md')) return 'text/markdown';
    if (lower.endsWith('.txt') || lower.endsWith('.java') || lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.sql') || lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'text/plain';
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'text/javascript';
    if (lower.endsWith('.json')) return 'application/json';
    if (lower.endsWith('.xml')) return 'application/xml';
    if (lower.endsWith('.csv')) return 'text/csv';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.png')) return 'image/png';
    return fallbackMime || 'application/octet-stream';
  }

  function base64ToFile(base64, name, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const resolvedMime = inferMimeFromName(name, mimeType);
    return new File([bytes], name || 'attachment.txt', { type: resolvedMime });
  }

  function countImagePreviews() {
    return document.querySelectorAll(
      'uploader-file-preview, .file-preview, [class*="file-preview"], [class*="file-chip"], [class*="image-preview"], [data-test-id*="image-preview"], [data-test-id*="file-preview"], .input-area-container img[src^="blob:"], .input-area-container img[src^="data:"]',
    ).length;
  }

  async function attachImages(editor, images) {
    if (!Array.isArray(images) || images.length === 0) return { ok: true, count: 0 };

    const files = images.map((img) => base64ToFile(img.base64, img.name, img.mimeType));
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);

    const beforePreviews = countImagePreviews();
    const beforeImgs = document.querySelectorAll('img').length;

    // Strategy 1: Paste event directly on the Quill editor (supported natively by Gemini Web without opening OS picker)
    editor.focus();
    const pasteEvt = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    editor.dispatchEvent(pasteEvt);

    let attached = false;
    const deadline = Date.now() + 2800;
    while (Date.now() < deadline) {
      await sleep(300);
      if (countImagePreviews() > beforePreviews || document.querySelectorAll('img').length > beforeImgs) {
        attached = true;
        break;
      }
    }

    // Strategy 2: Drag & drop event on the input container
    if (!attached) {
      const dropTarget =
        editor.closest('rich-textarea, .input-area-container, form, .text-input-field') || editor;
      for (const evtType of ['dragenter', 'dragover', 'drop']) {
        try {
          dropTarget.dispatchEvent(
            new DragEvent(evtType, {
              bubbles: true,
              cancelable: true,
              dataTransfer: dt,
            }),
          );
        } catch {
          // ignore
        }
      }
      const dropDeadline = Date.now() + 2200;
      while (Date.now() < dropDeadline) {
        await sleep(300);
        if (countImagePreviews() > beforePreviews || document.querySelectorAll('img').length > beforeImgs) {
          attached = true;
          break;
        }
      }
    }

    // Strategy 3: Fallback to any existing hidden <input type="file">
    if (!attached) {
      const fileInput = Array.from(document.querySelectorAll('input[type="file"]')).find((inp) => !inp.disabled);
      if (fileInput) {
        try {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(1200);
          attached = countImagePreviews() > beforePreviews || document.querySelectorAll('img').length > beforeImgs;
        } catch {
          // ignore
        }
      }
    }

    // Brief extra settle wait so upload progress finishes before clicking Send
    if (attached) {
      await sleep(900);
    }
    return { ok: attached, count: files.length, method: attached ? 'attached' : 'unconfirmed' };
  }

  async function waitForInput(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const el = findFirstVisible(SELECTORS.input);
      if (el) return el;
      await sleep(300);
    }
    throw new Error('Could not find Gemini Web prompt input box.');
  }

  async function submitPrompt(editor) {
    for (let i = 0; i < 20; i += 1) {
      const sendBtn = findFirstVisible(SELECTORS.sendBtn);
      if (sendBtn && isButtonEnabled(sendBtn)) {
        sendBtn.click();
        return 'button';
      }
      await sleep(150);
    }
    // Keyboard Enter fallback
    editor.focus();
    editor.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }),
    );
    editor.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }),
    );
    return 'enter';
  }

  function getModeMenuButton() {
    return (
      findFirstVisible([
        'button[data-test-id="bard-mode-menu-button"]',
        'button[aria-label*="模式选择器"]',
        'button[aria-label*="mode picker"]',
        'button[aria-label*="Open mode"]',
      ]) || null
    );
  }

  function normalizeText(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[\s_-]+/g, ' ')
      .trim();
  }

  function getVisibleModeOptions() {
    const raw = Array.from(
      document.querySelectorAll(
        '[role="menuitem"], [role="menuitemradio"], [role="option"], button.mat-mdc-menu-item, .cdk-overlay-pane button',
      ),
    ).filter(isVisible);
    const seen = new Set();
    const out = [];
    for (const el of raw) {
      if (seen.has(el)) continue;
      seen.add(el);
      const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) out.push({ el, text });
    }
    return out;
  }

  function parseModelSpec(requestedModel) {
    const raw = String(requestedModel || '').trim();
    const norm = normalizeText(raw);
    let thinkingLevel = null;
    if (/\bhigh\b|高|超级详尽/.test(norm)) thinkingLevel = 'high';
    else if (/\bmedium\b|\bmed\b|中|深度适中/.test(norm)) thinkingLevel = 'medium';
    else if (/\blow\b|低|快速/.test(norm)) thinkingLevel = 'low';

    let baseModel = raw
      .replace(/\b(high|medium|med|low)\b/gi, '')
      .replace(/(高|中|低|超级详尽|深度适中|快速)/g, '')
      .trim();
    if (!baseModel) baseModel = raw;
    return { baseModel, thinkingLevel };
  }

  function matchThinkingOption(optionText, thinkingLevel) {
    const n = normalizeText(optionText);
    if (thinkingLevel === 'high') return n.startsWith('高') || n.includes('超级详尽') || /\bhigh\b/.test(n);
    if (thinkingLevel === 'medium') return n.startsWith('中') || n.includes('深度适中') || /\bmedium\b/.test(n);
    if (thinkingLevel === 'low') return n.startsWith('低') || n.includes('快速') || /\blow\b/.test(n);
    return false;
  }

  async function openModeMenu() {
    const btn = getModeMenuButton();
    if (!btn) return null;
    btn.click();
    for (let i = 0; i < 12; i += 1) {
      await sleep(150);
      const options = getVisibleModeOptions();
      if (options.length > 0) return options;
    }
    return [];
  }

  function closeOpenMenu() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.click();
  }

  async function ensureModel(requestedModel) {
    const { baseModel, thinkingLevel } = parseModelSpec(requestedModel);
    if (!baseModel) return { selected: null, status: 'skipped' };

    let btn = getModeMenuButton();
    if (!btn) {
      for (let i = 0; i < 10 && !btn; i += 1) {
        await sleep(300);
        btn = getModeMenuButton();
      }
    }
    if (!btn) {
      return { selected: null, status: 'button_not_found', warning: 'Model picker button not found.' };
    }

    const currentText = String(btn.innerText || btn.getAttribute('aria-label') || '').trim();
    const normBase = normalizeText(baseModel);
    let modeStatus = 'already_selected';
    let finalModelText = currentText;

    // Step 1: Ensure base model (e.g. Neon)
    if (!normalizeText(currentText).includes(normBase)) {
      const options = await openModeMenu();
      if (!options || options.length === 0) {
        closeOpenMenu();
        return {
          selected: currentText,
          status: 'menu_empty',
          warning: `Model menu opened but no options were detected for "${baseModel}".`,
        };
      }
      const match = options.find((o) => normalizeText(o.text).includes(normBase));
      if (!match) {
        const available = options.map((o) => o.text.slice(0, 60)).slice(0, 12);
        closeOpenMenu();
        return {
          selected: currentText,
          status: 'not_found',
          availableOptions: available,
          warning: `Model "${baseModel}" not found. Available: ${available.join(' | ')}`,
        };
      }
      match.el.click();
      await sleep(350);
      const afterBtn = getModeMenuButton();
      finalModelText = afterBtn ? String(afterBtn.innerText || '').replace(/\s+/g, ' ').trim() : match.text;
      modeStatus = 'switched';
    }

    // Step 2: Ensure thinking level submenu (e.g. 思考等级 -> 高 / 超级详尽)
    if (!thinkingLevel) {
      return { selected: finalModelText, status: modeStatus };
    }

    // Skip reopening the menu if the button label already reflects the desired thinking level (e.g. "Neon 高")
    const levelAlreadyInLabel =
      (thinkingLevel === 'high' && /(?:^|\s)高(?:\s|$)|\bhigh\b|超级详尽/i.test(finalModelText)) ||
      (thinkingLevel === 'medium' && /(?:^|\s)中(?:\s|$)|\bmedium\b|深度适中/i.test(finalModelText)) ||
      (thinkingLevel === 'low' && /(?:^|\s)低(?:\s|$)|\blow\b|快速/i.test(finalModelText));
    if (levelAlreadyInLabel) {
      return {
        selected: `${finalModelText} (${thinkingLevel})`,
        status: modeStatus === 'switched' ? 'switched_model_and_level' : 'already_selected',
      };
    }

    const menuOptions = await openModeMenu();
    if (!menuOptions || menuOptions.length === 0) {
      return {
        selected: finalModelText,
        status: modeStatus,
        thinkingLevel: null,
        warning: 'Could not reopen mode menu to set thinking level.',
      };
    }

    const thinkingTrigger = menuOptions.find((o) => /思考等级|thinking level|reasoning/i.test(o.text));
    if (!thinkingTrigger) {
      closeOpenMenu();
      return {
        selected: finalModelText,
        status: modeStatus,
        thinkingLevel: null,
        warning: 'Thinking level submenu item (思考等级) not found.',
      };
    }

    // Hover + click trigger to open side submenu
    const trigEl = thinkingTrigger.el;
    const beforeTexts = new Set(menuOptions.map((o) => o.text));
    for (const evtType of ['pointerenter', 'mouseenter', 'mouseover']) {
      trigEl.dispatchEvent(new MouseEvent(evtType, { bubbles: true, cancelable: true }));
    }
    trigEl.click();

    let subOptions = [];
    for (let i = 0; i < 12; i += 1) {
      await sleep(150);
      const all = getVisibleModeOptions();
      const fresh = all.filter((o) => !beforeTexts.has(o.text) && matchThinkingOption(o.text, thinkingLevel));
      if (fresh.length > 0) {
        subOptions = all;
        break;
      }
      // Also accept if already visible in DOM
      if (all.some((o) => matchThinkingOption(o.text, thinkingLevel))) {
        subOptions = all;
        break;
      }
    }

    const levelMatch = subOptions.find((o) => matchThinkingOption(o.text, thinkingLevel));
    if (!levelMatch) {
      const available = subOptions.map((o) => o.text.slice(0, 60)).slice(0, 12);
      closeOpenMenu();
      return {
        selected: finalModelText,
        status: modeStatus,
        thinkingLevel: null,
        availableOptions: available,
        warning: `Thinking level "${thinkingLevel}" not found. Available: ${available.join(' | ')}`,
      };
    }

    levelMatch.el.click();
    await sleep(300);
    // Ensure menu closes cleanly
    if (getVisibleModeOptions().length > 0) {
      closeOpenMenu();
      await sleep(150);
    }

    return {
      selected: `${finalModelText} (${thinkingLevel})`,
      thinkingLevel: levelMatch.text,
      status: modeStatus === 'switched' ? 'switched_model_and_level' : 'set_thinking_level',
    };
  }

  async function runAskJob(jobId, payload) {
    const job = jobs.get(jobId);
    const timeoutMs = Number(payload.timeoutMs || 300000);
    const startedAt = Date.now();
    try {
      const editor = await waitForInput(15000);
      const targetModel = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'Neon High';
      job.debug = { phase: 'selecting_model', targetModel };
      const modelResult = await ensureModel(targetModel);

      const initialCount = getResponses().length;
      const initialLastText = initialCount > 0 ? extractResponseText(getResponses()[initialCount - 1]) : '';

      let attachResult = null;
      if (Array.isArray(payload.images) && payload.images.length > 0) {
        job.debug = { phase: 'attaching_images', count: payload.images.length, modelResult };
        attachResult = await attachImages(editor, payload.images);
      }

      job.debug = { phase: 'filling', initialCount, modelResult, attachResult };
      fillQuillEditor(editor, payload.prompt);
      await sleep(300);

      job.debug = { phase: 'sending', initialCount, modelResult };
      const submitMethod = await submitPrompt(editor);

      // Wait for new response or text change
      const deadline = startedAt + timeoutMs;
      let lastText = '';
      let stableTicks = 0;
      let sawNewTurn = false;

      while (Date.now() < deadline) {
        await sleep(600);
        const responses = getResponses();
        const count = responses.length;
        const currentResp = count > 0 ? responses[count - 1] : null;
        const currentText = extractResponseText(currentResp);
        const stopBtnVisible = Boolean(findFirstVisible(SELECTORS.stopBtn));
        const busyVisible = Boolean(
          currentResp &&
            (currentResp.getAttribute('aria-busy') === 'true' ||
              Array.from(
                currentResp.querySelectorAll('[aria-busy="true"], mat-progress-bar, .typing-indicator'),
              ).some(isVisible)),
        );
        const stopVisible = stopBtnVisible || busyVisible;

        if (count > initialCount || (currentText && currentText !== initialLastText)) {
          sawNewTurn = true;
        }

        job.debug = {
          phase: sawNewTurn ? 'streaming' : 'waiting',
          initialCount,
          count,
          stopVisible,
          stopBtnVisible,
          busyVisible,
          textLen: currentText.length,
          stableTicks,
          submitMethod,
          modelResult,
        };

        const endsIncomplete = /[，,：:、；;（(]$/.test(currentText);
        const requiredStable = endsIncomplete ? 10 : 6;

        if (sawNewTurn && currentText.length > 0 && (!stopVisible || !stopBtnVisible)) {
          if (currentText === lastText) {
            stableTicks += 1;
            const threshold = stopVisible ? requiredStable * 2 : requiredStable;
            if (stableTicks >= threshold) {
              job.status = 'done';
              job.result = {
                text: currentText,
                url: location.href,
                elapsedMs: Date.now() - startedAt,
                submitMethod,
                model: modelResult?.selected || null,
                ...(attachResult ? { attachResult } : {}),
                ...(modelResult?.warning ? { warnings: [modelResult.warning] } : {}),
                ...(modelResult?.availableOptions ? { availableModels: modelResult.availableOptions } : {}),
              };
              return;
            }
          } else {
            lastText = currentText;
            stableTicks = 0;
          }
        } else {
          lastText = currentText;
          stableTicks = 0;
        }
      }

      throw new Error(`Timed out waiting for Gemini Web reply (${JSON.stringify(job.debug || {})}).`);
    } catch (err) {
      job.status = 'error';
      job.error = err?.message || String(err);
    }
  }

  function buildStatus(probeDom = false) {
    const inputEl = findFirstVisible(SELECTORS.input);
    const sendBtn = findFirstVisible(SELECTORS.sendBtn);
    const stopBtn = findFirstVisible(SELECTORS.stopBtn);
    const responses = getResponses();
    const out = {
      url: location.href,
      title: document.title,
      inputReady: Boolean(inputEl),
      sendReady: Boolean(sendBtn),
      generating: Boolean(stopBtn),
      responseCount: responses.length,
    };
    if (probeDom) {
      const buttons = Array.from(document.querySelectorAll('button')).filter(isVisible);
      const modelCandidates = buttons
        .map((b) => ({
          text: String(b.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80),
          aria: b.getAttribute('aria-label'),
          testId: b.getAttribute('data-test-id'),
        }))
        .filter((b) => /neon|flash|pro|thinking|model|模式|模型|argon|carbon|hydrogen/i.test(`${b.text} ${b.aria || ''} ${b.testId || ''}`))
        .slice(0, 10);
      out.probe = {
        inputTag: inputEl ? `${inputEl.tagName.toLowerCase()}.${inputEl.className}` : null,
        sendAria: sendBtn ? sendBtn.getAttribute('aria-label') : null,
        stopAria: stopBtn ? stopBtn.getAttribute('aria-label') : null,
        keepaliveLoaded: document.documentElement?.dataset?.agyKeepalive === '1',
        keepaliveFlushes: Number(document.documentElement?.dataset?.agyKeepaliveFlushes || 0),
        modelCandidates,
      };
    }
    return out;
  }

  function renderIsland() {
    let el = document.getElementById(ISLAND_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = ISLAND_ID;
      el.innerHTML = [
        '<span class="agy-dot" data-state="offline"></span>',
        '<span class="agy-label">Gemini Web 外脑</span>',
        '<span class="agy-status">未连接</span>',
        '<button type="button" class="agy-btn">暂停</button>',
      ].join('');
      const btn = el.querySelector('.agy-btn');
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' }, (res) => {
          if (res) {
            islandState = res;
            renderIsland();
          }
        });
      });
      document.documentElement.appendChild(el);
    }

    const dot = el.querySelector('.agy-dot');
    const status = el.querySelector('.agy-status');
    const btn = el.querySelector('.agy-btn');

    if (islandState.paused) {
      dot.dataset.state = 'paused';
      status.textContent = '已暂停';
      btn.textContent = '恢复';
    } else if (islandState.busy) {
      dot.dataset.state = 'busy';
      status.textContent = '生成中…';
      btn.textContent = '暂停';
    } else if (islandState.connected) {
      dot.dataset.state = 'online';
      status.textContent = '就绪';
      btn.textContent = '暂停';
    } else {
      dot.dataset.state = 'offline';
      status.textContent = '未连接';
      btn.textContent = '暂停';
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'PING') {
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'ISLAND_STATE') {
      islandState = msg;
      renderIsland();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'STATUS') {
      sendResponse(buildStatus(Boolean(msg.probeDom)));
      return;
    }
    if (msg.type === 'ASK_START') {
      const { jobId, payload } = msg;
      jobs.set(jobId, { status: 'running', debug: { phase: 'init' } });
      runAskJob(jobId, payload);
      sendResponse({ accepted: true });
      return;
    }
    if (msg.type === 'ASK_POLL') {
      const job = jobs.get(msg.jobId);
      if (!job) {
        sendResponse({ status: 'error', error: 'Unknown jobId' });
        return;
      }
      sendResponse(job);
      if (job.status === 'done' || job.status === 'error') {
        jobs.delete(msg.jobId);
      }
      return;
    }
  });

  renderIsland();
  chrome.runtime.sendMessage({ type: 'GET_ISLAND_STATE' }, (res) => {
    if (res) {
      islandState = res;
      renderIsland();
    }
  });
})();
