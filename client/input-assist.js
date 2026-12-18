  function initInputAssist() {
    if (window !== window.top || window.__agyInputAssist) return;
    window.__agyInputAssist = true;

    const isStandalone = () =>
      Boolean(window.matchMedia?.('(display-mode: standalone), (display-mode: window-controls-overlay), (display-mode: minimal-ui)')?.matches ||
        navigator.standalone === true);

    // PWA: upstream disables Ctrl+N on web (browser-reserved); map to Ctrl+Shift+O (new conversation).
    document.addEventListener('keydown', (ev) => {
      if (ev.isTrusted === false || !isStandalone()) return;
      if (!ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey || (ev.key || '').toLowerCase() !== 'n') return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      (document.activeElement || document).dispatchEvent(new KeyboardEvent('keydown', {
        key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, composed: true,
      }));
    }, true);
  }
