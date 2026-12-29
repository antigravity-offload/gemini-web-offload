(() => {
  if (window.__agyGeminiBgKeepaliveLoaded) return;
  window.__agyGeminiBgKeepaliveLoaded = true;

  const markLoaded = () => {
    try {
      if (document.documentElement) {
        document.documentElement.dataset.agyKeepalive = '1';
      }
    } catch {
      // ignore
    }
  };
  markLoaded();
  document.addEventListener('DOMContentLoaded', markLoaded, { once: true });

  const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  const getRealHidden = () => {
    try {
      return hiddenDesc && hiddenDesc.get ? Boolean(hiddenDesc.get.call(document)) : false;
    } catch {
      return false;
    }
  };

  // Keep Gemini Web thinking the tab is visible & focused so it doesn't pause streaming/submit.
  try {
    Object.defineProperty(Document.prototype, 'hidden', {
      configurable: true,
      get() {
        return false;
      },
    });
    Object.defineProperty(Document.prototype, 'visibilityState', {
      configurable: true,
      get() {
        return 'visible';
      },
    });
    Document.prototype.hasFocus = function patchedHasFocus() {
      return true;
    };
  } catch {
    // Ignore if browser locks these descriptors.
  }

  const nativeRAF = window.requestAnimationFrame.bind(window);
  const nativeCAF = window.cancelAnimationFrame.bind(window);
  const nativeRIC = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback.bind(window) : null;
  const nativeCIC = typeof window.cancelIdleCallback === 'function' ? window.cancelIdleCallback.bind(window) : null;

  let nextBgId = 1000000000;
  let flushCount = 0;
  const pendingNativeRaf = new Map();
  const bgRafQueue = new Map();
  const pendingNativeRic = new Map();
  const bgRicQueue = new Map();

  function makeIdleDeadline() {
    const start = performance.now();
    return {
      didTimeout: false,
      timeRemaining() {
        return Math.max(0, 16 - (performance.now() - start));
      },
    };
  }

  function flushAllPending() {
    if (!getRealHidden()) return;
    const rafToRun = [];
    const ricToRun = [];

    if (pendingNativeRaf.size > 0) {
      for (const [id, cb] of pendingNativeRaf.entries()) {
        nativeCAF(id);
        rafToRun.push(cb);
      }
      pendingNativeRaf.clear();
    }
    if (bgRafQueue.size > 0) {
      for (const [, entry] of bgRafQueue.entries()) {
        clearTimeout(entry.timer);
        rafToRun.push(entry.cb);
      }
      bgRafQueue.clear();
    }

    if (pendingNativeRic.size > 0) {
      for (const [id, cb] of pendingNativeRic.entries()) {
        if (nativeCIC) nativeCIC(id);
        ricToRun.push(cb);
      }
      pendingNativeRic.clear();
    }
    if (bgRicQueue.size > 0) {
      for (const [, entry] of bgRicQueue.entries()) {
        clearTimeout(entry.timer);
        ricToRun.push(entry.cb);
      }
      bgRicQueue.clear();
    }

    if (rafToRun.length === 0 && ricToRun.length === 0) return;

    flushCount += 1;
    try {
      if (document.documentElement) {
        document.documentElement.dataset.agyKeepaliveFlushes = String(flushCount);
      }
    } catch {
      // ignore
    }

    const now = performance.now();
    for (const cb of rafToRun) {
      try {
        cb(now);
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }
    for (const cb of ricToRun) {
      try {
        cb(makeIdleDeadline());
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }
  }

  window.requestAnimationFrame = function patchedRAF(cb) {
    if (typeof cb !== 'function') return nativeRAF(cb);
    if (!getRealHidden()) {
      let id;
      id = nativeRAF((ts) => {
        if (!pendingNativeRaf.has(id)) return;
        pendingNativeRaf.delete(id);
        cb(ts);
      });
      pendingNativeRaf.set(id, cb);
      return id;
    }

    const id = nextBgId++;
    const timer = setTimeout(() => {
      const entry = bgRafQueue.get(id);
      if (!entry) return;
      bgRafQueue.delete(id);
      entry.cb(performance.now());
    }, 50);
    bgRafQueue.set(id, { cb, timer });
    return id;
  };

  window.cancelAnimationFrame = function patchedCAF(id) {
    if (pendingNativeRaf.has(id)) {
      pendingNativeRaf.delete(id);
      return nativeCAF(id);
    }
    const entry = bgRafQueue.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      bgRafQueue.delete(id);
      return;
    }
    return nativeCAF(id);
  };

  if (nativeRIC) {
    window.requestIdleCallback = function patchedRIC(cb, opts) {
      if (typeof cb !== 'function') return nativeRIC(cb, opts);
      if (!getRealHidden()) {
        let id;
        id = nativeRIC((deadline) => {
          if (!pendingNativeRic.has(id)) return;
          pendingNativeRic.delete(id);
          cb(deadline);
        }, opts);
        pendingNativeRic.set(id, cb);
        return id;
      }

      const id = nextBgId++;
      const timer = setTimeout(() => {
        const entry = bgRicQueue.get(id);
        if (!entry) return;
        bgRicQueue.delete(id);
        entry.cb(makeIdleDeadline());
      }, 50);
      bgRicQueue.set(id, { cb, timer });
      return id;
    };

    window.cancelIdleCallback = function patchedCIC(id) {
      if (pendingNativeRic.has(id)) {
        pendingNativeRic.delete(id);
        return nativeCIC(id);
      }
      const entry = bgRicQueue.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        bgRicQueue.delete(id);
        return;
      }
      return nativeCIC(id);
    };
  }

  // Swallow hidden visibilitychange transitions and flush any callbacks registered right before hiding.
  const onVisibilityChange = (e) => {
    if (getRealHidden()) {
      e.stopImmediatePropagation();
      setTimeout(flushAllPending, 50);
    }
  };
  window.addEventListener('visibilitychange', onVisibilityChange, true);
  document.addEventListener('visibilitychange', onVisibilityChange, true);

  // Triggered by content.js whenever Service Worker SW_SLEEP wakes up, bypassing deep background timer throttling.
  window.addEventListener('__agy_flush_raf', flushAllPending);
})();
