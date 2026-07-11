// Webview client: renders the opencode session with xterm.js and relays I/O to
// the extension host, which owns the PTY bridge process.
(function () {
  const overlay = document.getElementById('overlay');
  const overlayText = document.getElementById('overlay-text');
  const fail = (label, detail) => {
    if (overlayText) {
      overlayText.textContent = label + (detail ? '\n' + detail : '');
    }
    if (overlay) {
      overlay.hidden = false;
    }
  };
  window.addEventListener('error', (event) => {
    const message = (event && event.message) || String(event);
    // "ResizeObserver loop …" is a benign layout notification, not a crash.
    if (message.indexOf('ResizeObserver') !== -1) {
      return;
    }
    fail('起動に失敗しました', message);
  });

  const vscode = acquireVsCodeApi();

  if (typeof Terminal === 'undefined' || typeof FitAddon === 'undefined') {
    fail(
      'xterm.js の読み込みに失敗しました',
      'CSP かリソースパスの問題です。Webview DevTools の Console を確認してください。'
    );
    return;
  }

  // xterm.js exposes `Terminal` as the class directly, but the fit addon's UMD
  // build assigns the whole module namespace to `window.FitAddon`, so the actual
  // constructor lives at FitAddon.FitAddon. Support both shapes.
  const FitAddonCtor = typeof FitAddon === 'function' ? FitAddon : FitAddon.FitAddon;
  if (typeof FitAddonCtor !== 'function') {
    fail('fit アドオンの初期化に失敗しました', 'FitAddon constructor not found');
    return;
  }

  const readVar = (name, fallback) => {
    const value = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    return value || fallback;
  };

  const theme = {
    background: readVar('--vscode-panel-background', '#1e1e1e'),
    foreground: readVar('--vscode-terminal-foreground', readVar('--vscode-foreground', '#cccccc')),
    cursor: readVar('--vscode-terminalCursor-foreground', readVar('--vscode-foreground', '#cccccc')),
    selectionBackground: readVar('--vscode-terminal-selectionBackground', 'rgba(255,255,255,0.2)'),
    black: readVar('--vscode-terminal-ansiBlack', '#000000'),
    red: readVar('--vscode-terminal-ansiRed', '#cd3131'),
    green: readVar('--vscode-terminal-ansiGreen', '#0dbc79'),
    yellow: readVar('--vscode-terminal-ansiYellow', '#e5e510'),
    blue: readVar('--vscode-terminal-ansiBlue', '#2472c8'),
    magenta: readVar('--vscode-terminal-ansiMagenta', '#bc3fbc'),
    cyan: readVar('--vscode-terminal-ansiCyan', '#11a8cd'),
    white: readVar('--vscode-terminal-ansiWhite', '#e5e5e5'),
    brightBlack: readVar('--vscode-terminal-ansiBrightBlack', '#666666'),
    brightRed: readVar('--vscode-terminal-ansiBrightRed', '#f14c4c'),
    brightGreen: readVar('--vscode-terminal-ansiBrightGreen', '#23d18b'),
    brightYellow: readVar('--vscode-terminal-ansiBrightYellow', '#f5f543'),
    brightBlue: readVar('--vscode-terminal-ansiBrightBlue', '#3b8eea'),
    brightMagenta: readVar('--vscode-terminal-ansiBrightMagenta', '#d670d6'),
    brightCyan: readVar('--vscode-terminal-ansiBrightCyan', '#29b8db'),
    brightWhite: readVar('--vscode-terminal-ansiBrightWhite', '#e5e5e5')
  };

  const term = new Terminal({
    allowProposedApi: true,
    cursorBlink: true,
    fontSize: 13,
    fontFamily: readVar('--vscode-editor-font-family', 'monospace'),
    theme,
    scrollback: 10000
  });
  const fitAddon = new FitAddonCtor();
  term.loadAddon(fitAddon);
  term.open(document.getElementById('terminal'));

  // --- IME (composition) guards -----------------------------------------
  // xterm receives IME input through a hidden textarea absolutely positioned
  // at the cursor cell. While Japanese pre-conversion text grows past the
  // sidebar edge it wraps, the textarea/composition-view overflow their
  // containers, and the browser's "keep the caret visible" auto-scroll starts
  // fighting xterm's own scroll position — the ~3Hz up/down runaway. Two
  // defenses:
  //   1. Track composition state; the resize pipeline below is frozen during
  //      composition and re-evaluated once on compositionend.
  //   2. Clamp scroll on every container that should never scroll (the
  //      browser happily scrolls overflow:hidden elements via scrollIntoView).
  //      The real scroll surface (.xterm-viewport) is deliberately NOT touched.
  let composing = false;
  if (term.textarea) {
    term.textarea.addEventListener('compositionstart', () => {
      composing = true;
    });
    term.textarea.addEventListener('compositionend', () => {
      composing = false;
      doFit();
    });
  }

  const clampScroll = (el) => {
    if (!el) {
      return;
    }
    el.addEventListener('scroll', () => {
      if (el.scrollTop !== 0) {
        el.scrollTop = 0;
      }
      if (el.scrollLeft !== 0) {
        el.scrollLeft = 0;
      }
    });
  };
  clampScroll(document.getElementById('terminal'));
  clampScroll(document.body);
  clampScroll(document.documentElement);
  clampScroll(term.element); // .terminal
  if (term.element) {
    clampScroll(term.element.querySelector('.xterm-screen'));
  }

  const encoder = new TextEncoder();
  const bytesToBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  };
  const base64ToBytes = (b64) => {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  };

  // --- resize pipeline -------------------------------------------------
  // Symptom this guards against: with scrollback accumulated, a ~3Hz feedback
  // loop (resize -> opencode full redraw -> layout/scroll correction -> resize)
  // makes the viewport jump up and down. So instead of fitAddon.fit() (which
  // resizes the terminal unconditionally and reflows the whole scrollback) we
  // propose dimensions ourselves and gate the actual resize:
  //   - >=2 col or any row change: apply immediately (real sidebar resize).
  //   - +-1 col wobble: apply only if it persists for SETTLE_MS (drift
  //     protection for slow drags) - a flapping scrollbar never settles, so
  //     the oscillation is swallowed.
  const DEBUG_FIT = false;
  const SETTLE_MS = 350;
  let lastSentCols = 0;
  let lastSentRows = 0;
  let fitScheduled = false;
  let settleTimer = null;

  const logFit = (reason, extra) => {
    if (!DEBUG_FIT) {
      return;
    }
    const viewport = document.querySelector('.xterm-viewport');
    console.log('[fit]', reason, {
      termCols: term.cols,
      termRows: term.rows,
      viewportClientWidth: viewport && viewport.clientWidth,
      viewportOffsetWidth: viewport && viewport.offsetWidth,
      viewportScrollTop: viewport && viewport.scrollTop,
      viewportScrollHeight: viewport && viewport.scrollHeight,
      viewportClientHeight: viewport && viewport.clientHeight,
      ...extra
    });
  };

  const applyDims = (dims, reason) => {
    if (term.cols !== dims.cols || term.rows !== dims.rows) {
      logFit('resize:' + reason, { toCols: dims.cols, toRows: dims.rows });
      term.resize(dims.cols, dims.rows);
    }
    if (lastSentCols !== term.cols || lastSentRows !== term.rows) {
      lastSentCols = term.cols;
      lastSentRows = term.rows;
      vscode.postMessage({ type: 'resize', cols: term.cols, rows: term.rows });
    }
  };

  const evaluateFit = () => {
    // Never react to layout wobble caused by in-progress IME composition;
    // compositionend triggers one clean re-evaluation.
    if (composing) {
      return;
    }
    let dims;
    try {
      dims = fitAddon.proposeDimensions();
    } catch (err) {
      return;
    }
    if (!dims || !isFinite(dims.cols) || !isFinite(dims.rows) || dims.cols < 2 || dims.rows < 1) {
      return;
    }
    const colDelta = Math.abs(dims.cols - term.cols);
    const rowDelta = Math.abs(dims.rows - term.rows);
    if (colDelta === 0 && rowDelta === 0) {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      // Grid already matches; make sure opencode knows the size at least once.
      if (lastSentCols === 0) {
        applyDims(dims, 'initial');
      }
      return;
    }
    if (lastSentCols === 0 || rowDelta >= 1 || colDelta >= 2) {
      applyDims(dims, 'immediate');
      return;
    }
    // +-1 col wobble: only accept it once it has been stable for SETTLE_MS.
    logFit('wobble-deferred', { proposedCols: dims.cols, proposedRows: dims.rows });
    if (settleTimer) {
      clearTimeout(settleTimer);
    }
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (composing) {
        return;
      }
      let settled;
      try {
        settled = fitAddon.proposeDimensions();
      } catch (err) {
        return;
      }
      if (settled && settled.cols === dims.cols && settled.rows === dims.rows) {
        applyDims(settled, 'settled');
      }
    }, SETTLE_MS);
  };

  // Coalesce bursts of resize notifications into one evaluation per frame.
  const doFit = () => {
    if (fitScheduled) {
      return;
    }
    fitScheduled = true;
    requestAnimationFrame(() => {
      fitScheduled = false;
      evaluateFit();
    });
  };

  term.onData((data) => {
    vscode.postMessage({ type: 'input', data: bytesToBase64(encoder.encode(data)) });
  });

  // Ctrl+V (SYN) — opencode reads the OS clipboard itself on this byte and
  // attaches images natively. It does NOT insert clipboard text, so we only
  // send it when the clipboard holds an image.
  const CTRL_V = new Uint8Array([0x16]);
  const sendCtrlV = () => {
    vscode.postMessage({ type: 'input', data: bytesToBase64(CTRL_V) });
  };

  // In a webview, Ctrl+V / Ctrl+Shift+V arrive as key events but never fire a
  // native `paste` event, so we inspect the clipboard ourselves and dispatch:
  //   image -> Ctrl+V to opencode, which attaches it from the clipboard.
  //   text  -> term.paste(), which honours opencode's bracketed-paste mode.
  // navigator.clipboard.read() (needed to see image types) is often blocked in
  // webviews, so we don't trust it as the only signal: if there is no readable
  // text, we assume an image the API wouldn't expose and let opencode attach it.
  const pasteFromClipboard = async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        if (items.some((item) => item.types.some((t) => t.startsWith('image/')))) {
          sendCtrlV();
          return;
        }
      }
    } catch (err) {
      /* read() unavailable — fall back to the text/empty heuristic below */
    }
    let text = '';
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        text = await navigator.clipboard.readText();
      }
    } catch (err) {
      /* readText unavailable */
    }
    if (text) {
      term.paste(text);
    } else {
      // No text and no exposed image type: most likely an image the webview
      // clipboard API refused to surface. Hand off to opencode's native attach.
      sendCtrlV();
    }
  };

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') {
      return true;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'v') {
      pasteFromClipboard();
      return false;
    }
    // Ctrl+A is left to opencode (beginning-of-line). The terminal can't scope a
    // visual selection to opencode's input box, so hijacking it to select the
    // whole buffer is more harmful than useful; use Ctrl+U inside opencode to
    // clear input.
    //
    // Ctrl+Shift+A selects the whole terminal buffer for copying instead.
    if (mod && event.shiftKey && key === 'a') {
      term.selectAll();
      return false;
    }
    // Ctrl+Shift+C copies the current selection (Ctrl+C stays SIGINT).
    if (mod && event.shiftKey && key === 'c' && term.hasSelection()) {
      const selection = term.getSelection();
      if (selection && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(selection).catch(() => undefined);
      }
      return false;
    }
    return true;
  });

  // Native paste (context menu / middle-click): xterm handles text on its own,
  // but ignores images. For an image, hand off to opencode's own clipboard attach.
  window.addEventListener('paste', (event) => {
    const items = event.clipboardData && event.clipboardData.items;
    if (!items) {
      return;
    }
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].type && items[i].type.startsWith('image/')) {
        event.preventDefault();
        sendCtrlV();
        return;
      }
    }
  });

  let restartable = false;
  const showOverlay = (text) => {
    overlayText.textContent = text;
    overlay.hidden = false;
  };
  const hideOverlay = () => {
    overlay.hidden = true;
  };

  overlay.addEventListener('click', () => {
    if (!restartable) {
      return;
    }
    restartable = false;
    hideOverlay();
    term.reset();
    vscode.postMessage({ type: 'restart' });
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'output':
        term.write(base64ToBytes(msg.data));
        break;
      case 'exit':
        restartable = true;
        showOverlay(
          msg.code === 0
            ? 'opencode セッションが終了しました · クリックで再起動'
            : 'opencode セッションが終了しました (code ' + msg.code + ') · クリックで再起動'
        );
        break;
      case 'error':
        term.write('\r\n\x1b[31m' + msg.message + '\x1b[0m\r\n');
        break;
      case 'started':
        hideOverlay();
        term.focus();
        break;
    }
  });

  const resizeObserver = new ResizeObserver(() => doFit());
  resizeObserver.observe(document.getElementById('terminal'));
  window.addEventListener('resize', doFit);

  // Give layout a tick to settle before the first fit + handshake.
  requestAnimationFrame(() => {
    doFit();
    vscode.postMessage({ type: 'ready', cols: term.cols, rows: term.rows });
  });
})();
