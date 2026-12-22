  function initMobileFileSheet() {
    const isMobilePickerEnv =
      window === window.top &&
      typeof HTMLInputElement !== 'undefined' &&
      HTMLInputElement.prototype &&
      (window.matchMedia?.('(pointer: coarse)')?.matches ||
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || ''));

    if (!isMobilePickerEnv || window.__agyMobileFilePickerPatched) return;
    window.__agyMobileFilePickerPatched = true;
    const origInputClick = HTMLInputElement.prototype.click;
    const origElFocus = HTMLElement.prototype.focus;
    let isFileSheetOpen = false;
    let suppressEditableFocusUntil = 0;

    const isEditableEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        return t !== 'file' && t !== 'button' && t !== 'submit' && t !== 'reset' && t !== 'checkbox' && t !== 'radio';
      }
      return Boolean(
        el.isContentEditable ||
        el.closest?.('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'),
      );
    };

    const blurActiveEditable = () => {
      try {
        const active = document.activeElement;
        if (isEditableEl(active)) active.blur();
        navigator?.virtualKeyboard?.hide?.();
      } catch {}
    };

    const armFocusSuppression = (ms = 800) => {
      suppressEditableFocusUntil = Math.max(suppressEditableFocusUntil, Date.now() + ms);
      blurActiveEditable();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(blurActiveEditable);
      }
    };

    HTMLElement.prototype.focus = function(...args) {
      try {
        if ((isFileSheetOpen || Date.now() < suppressEditableFocusUntil) && isEditableEl(this)) {
          return;
        }
      } catch {}
      return origElFocus.apply(this, args);
    };

    document.addEventListener(
      'pointerdown',
      (ev) => {
        try {
          if (!isFileSheetOpen && isEditableEl(ev.target)) {
            suppressEditableFocusUntil = 0;
          }
        } catch {}
      },
      true,
    );

    // Avoid */*, image/*, video/*, audio/*, .ts (video/mp2ts) and .svg (image/svg+xml)
    // so Chrome Android opens DocumentsUI directly instead of showing Camera/Camcorder/Recorder chooser
    const DOC_FILE_ACCEPT =
      'application/*,text/*,application/octet-stream,.pdf,.txt,.md,.markdown,.json,.csv,.tsv,.xml,.yaml,.yml,.toml,.ini,.cfg,.conf,.log,.py,.js,.mjs,.cjs,.jsx,.tsx,.go,.rs,.java,.kt,.kts,.c,.cpp,.cc,.h,.hpp,.cs,.rb,.php,.swift,.sh,.bash,.sql,.html,.htm,.css,.scss,.zip,.tar,.gz,.7z,.rar,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.apk,.bin';

    const makeSvgIcon = (kind) => {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.65');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const addEl = (tag, attrs) => {
        const node = document.createElementNS(ns, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        svg.appendChild(node);
      };
      if (kind === 'photo') {
        addEl('rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' });
        addEl('circle', { cx: '9', cy: '9', r: '2' });
        addEl('path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' });
      } else if (kind === 'video') {
        addEl('path', { d: 'm16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5' });
        addEl('rect', { x: '2', y: '6', width: '14', height: '12', rx: '2' });
      } else if (kind === 'camera') {
        addEl('path', { d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z' });
        addEl('circle', { cx: '12', cy: '13', r: '3' });
      } else {
        addEl('path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' });
        addEl('path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' });
      }
      return svg;
    };

    const openMobileFileSheet = (input) => {
      const existing = document.getElementById('agy-relay-file-sheet-backdrop');
      if (existing) existing.remove();
      if (!document.body) {
        armFocusSuppression(850);
        origInputClick.call(input);
        return;
      }

      const prevAccept = input.getAttribute('accept');
      const prevCapture = input.getAttribute('capture');
      isFileSheetOpen = true;
      armFocusSuppression(900);

      const backdrop = document.createElement('div');
      backdrop.id = 'agy-relay-file-sheet-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');

      const sheet = document.createElement('div');
      sheet.id = 'agy-relay-file-sheet';

      const grabber = document.createElement('div');
      grabber.className = 'agy-relay-sheet-grabber';
      const grabberBar = document.createElement('div');
      grabberBar.className = 'agy-relay-sheet-grabber-bar';
      grabber.appendChild(grabberBar);

      const group = document.createElement('div');
      group.className = 'agy-relay-sheet-group';

      const title = document.createElement('div');
      title.className = 'agy-relay-sheet-title';
      title.textContent = 'Files';
      group.appendChild(title);

      let closed = false;
      const closeSheet = () => {
        if (closed) return;
        closed = true;
        isFileSheetOpen = false;
        armFocusSuppression(450);
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.dataset.visible = '0';
        sheet.style.transform = '';
        setTimeout(() => backdrop.remove(), 220);
      };

      const onKeyDown = (ev) => {
        if (ev.key === 'Escape') closeSheet();
      };
      document.addEventListener('keydown', onKeyDown, true);

      const restoreAttrs = () => {
        if (prevAccept === null) input.removeAttribute('accept');
        else input.setAttribute('accept', prevAccept);
        if (prevCapture === null) input.removeAttribute('capture');
        else input.setAttribute('capture', prevCapture);
      };

      const pickWith = (acceptVal, captureVal) => {
        if (acceptVal) input.setAttribute('accept', acceptVal);
        else input.removeAttribute('accept');
        if (captureVal) input.setAttribute('capture', captureVal);
        else input.removeAttribute('capture');

        const cleanup = () => {
          input.removeEventListener('change', cleanup);
          input.removeEventListener('cancel', cleanup);
          window.removeEventListener('focus', onWinFocus);
          armFocusSuppression(450);
          restoreAttrs();
        };
        const onWinFocus = () => {
          armFocusSuppression(550);
          setTimeout(cleanup, 600);
        };
        input.addEventListener('change', cleanup, { once: true });
        input.addEventListener('cancel', cleanup, { once: true });
        window.addEventListener('focus', onWinFocus, { once: true });

        closeSheet();
        armFocusSuppression(900);
        origInputClick.call(input);
      };

      const options = [
        { icon: 'photo', label: '相册照片', accept: 'image/*', capture: '' },
        { icon: 'video', label: '相册视频', accept: 'video/*', capture: '' },
        { icon: 'camera', label: '相机拍照', accept: 'image/*', capture: 'environment' },
        { icon: 'file', label: '本地文件', accept: DOC_FILE_ACCEPT, capture: '' },
      ];

      for (const opt of options) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agy-relay-sheet-btn';
        const labelSpan = document.createElement('span');
        labelSpan.textContent = opt.label;
        btn.append(makeSvgIcon(opt.icon), labelSpan);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          pickWith(opt.accept, opt.capture);
        });
        group.appendChild(btn);
      }

      let dragStartY = 0;
      let dragDeltaY = 0;
      sheet.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        dragStartY = e.touches[0].clientY;
        dragDeltaY = 0;
        sheet.style.transition = 'none';
      }, { passive: true });
      sheet.addEventListener('touchmove', (e) => {
        if (!dragStartY || e.touches.length !== 1) return;
        dragDeltaY = Math.max(0, e.touches[0].clientY - dragStartY);
        if (dragDeltaY > 0) {
          sheet.style.transform = 'translateY(' + dragDeltaY + 'px)';
        }
      }, { passive: true });
      const endDrag = () => {
        if (!dragStartY) return;
        dragStartY = 0;
        sheet.style.transition = '';
        if (dragDeltaY > 72) {
          closeSheet();
        } else {
          sheet.style.transform = '';
        }
        dragDeltaY = 0;
      };
      sheet.addEventListener('touchend', endDrag, { passive: true });
      sheet.addEventListener('touchcancel', endDrag, { passive: true });

      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeSheet();
      });

      sheet.append(grabber, group);
      backdrop.appendChild(sheet);
      document.body.appendChild(backdrop);
      requestAnimationFrame(() => {
        backdrop.dataset.visible = '1';
      });
    };

    // Short enough to feel snappy before Android's photo-picker launch latency,
    // while still well above a normal tap (~80-150ms).
    const LONG_PRESS_MS = 260;
    const LONG_PRESS_MOVE_PX = 10;
    const isIOS =
      /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const EXCLUDE_LABEL_RE =
      /new\s*(chat|convo|conversation|tab|window|project|workspace|folder|file)|zoom|scale|increment|新建|新对话|放大|增加/;
    const STRONG_ADD_LABEL_RE =
      /\b(add\s*(context|file|files|image|images|photo|photos|media|attachment|attachments)|attach|attachment|upload)\b|添加(上下文|文件|图片|附件)|上传|附件/;
    const GENERIC_ADD_LABEL_RE = /^(add|insert|plus|添加|插入)$/i;

    const findComposerEditable = (el) => {
      let cur = el;
      for (let depth = 0; depth < 7 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
        const editable = cur.querySelector?.(
          'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]',
        );
        if (editable) return editable;
        cur = cur.parentElement;
      }
      return null;
    };

    const hasPlusSvg = (btn) => {
      const svgs = btn.querySelectorAll?.('svg');
      if (!svgs || svgs.length === 0) return false;
      for (let i = 0; i < svgs.length; i++) {
        const svg = svgs[i];
        const cls = (svg.getAttribute('class') || '').toLowerCase();
        const dataIcon = (svg.getAttribute('data-icon') || svg.getAttribute('data-lucide') || '').toLowerCase();
        if (cls.includes('lucide-plus') || cls.includes('icon-plus') || dataIcon === 'plus') return true;
        const paths = svg.querySelectorAll?.('path, line');
        if (paths && paths.length >= 1 && paths.length <= 2) {
          let combined = '';
          for (let j = 0; j < paths.length; j++) {
            const p = paths[j];
            if (p.tagName.toLowerCase() === 'path') {
              combined += ' ' + (p.getAttribute('d') || '');
            } else {
              combined += ' L' + (p.getAttribute('x1') || '') + ',' + (p.getAttribute('y1') || '') +
                ',' + (p.getAttribute('x2') || '') + ',' + (p.getAttribute('y2') || '');
            }
          }
          // Standard 24x24 / 16x16 / 20x20 centered cross paths (e.g. M5 12h14 M12 5v14)
          if (
            /M\s*5\s*,?\s*12\s*[hH]\s*14/.test(combined) && /M\s*12\s*,?\s*5\s*[vV]\s*14/.test(combined) ||
            /M\s*12\s*,?\s*5\s*[vV]\s*14/.test(combined) && /M\s*5\s*,?\s*12\s*[hH]\s*14/.test(combined) ||
            /M\s*12\s*,?\s*4\s*[vV]\s*16/.test(combined) && /M\s*4\s*,?\s*12\s*[hH]\s*16/.test(combined) ||
            /M\s*8\s*,?\s*3\s*[vV]\s*10/.test(combined) && /M\s*3\s*,?\s*8\s*[hH]\s*10/.test(combined)
          ) {
            return true;
          }
        }
      }
      return false;
    };

    const findPlusButton = (target) => {
      if (!target || typeof target.closest !== 'function') return null;
      const direct = target.closest(
        '[data-testid="chat-composer-attach"], [data-testid="chat-composer-attach-wrapper"] button, [data-testid="chat-composer-attach-wrapper"] [role="button"]',
      );
      if (direct) {
        if (direct.disabled || direct.getAttribute?.('aria-disabled') === 'true') return null;
        return direct;
      }
      const btn = target.closest('button, [role="button"]');
      if (!btn || btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return null;
      if (btn.closest?.('#agy-relay-file-sheet-backdrop, #agy-relay-net-banner, #agy-relay-push-banner')) {
        return null;
      }
      const label = ((btn.getAttribute?.('aria-label') || '') + ' ' + (btn.getAttribute?.('title') || ''))
        .trim()
        .toLowerCase();
      if (label && EXCLUDE_LABEL_RE.test(label)) return null;
      if (label && STRONG_ADD_LABEL_RE.test(label)) return btn;

      const text = (btn.textContent || '').trim();
      const looksLikePlus =
        text === '+' ||
        text === '＋' ||
        GENERIC_ADD_LABEL_RE.test(label) ||
        (!text && hasPlusSvg(btn));
      if (!looksLikePlus) return null;
      if (btn.closest?.('nav, aside')) return null;
      if (findComposerEditable(btn)) return btn;
      return null;
    };

    const findFileInputForButton = (btn) => {
      const isUsable = (el) => {
        if (!el || el.tagName !== 'INPUT' || el.type !== 'file') return false;
        if (el.webkitdirectory || el.hasAttribute('webkitdirectory')) return false;
        if (el.getAttribute('data-testid') === 'chat-composer-folder-input') return false;
        const acc = (el.getAttribute('accept') || '').trim().toLowerCase();
        return !acc || acc === '*/*' || acc.includes('image');
      };
      let cur = btn;
      for (let depth = 0; depth < 7 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
        const inputs = cur.querySelectorAll?.('input[type="file"]');
        if (inputs && inputs.length > 0) {
          for (let i = 0; i < inputs.length; i++) {
            if (isUsable(inputs[i])) return inputs[i];
          }
        }
        cur = cur.parentElement;
      }
      const all = document.querySelectorAll?.('input[type="file"]');
      if (all && all.length > 0) {
        const usable = [];
        for (let i = 0; i < all.length; i++) {
          if (isUsable(all[i])) usable.push(all[i]);
        }
        if (usable.length === 1) return usable[0];
      }
      return null;
    };

    const pickImagesWithInput = (input) => {
      const prevAccept = input.getAttribute('accept');
      const prevCapture = input.getAttribute('capture');
      const restoreAttrs = () => {
        if (prevAccept === null) input.removeAttribute('accept');
        else input.setAttribute('accept', prevAccept);
        if (prevCapture === null) input.removeAttribute('capture');
        else input.setAttribute('capture', prevCapture);
      };
      const cleanup = () => {
        input.removeEventListener('change', cleanup);
        input.removeEventListener('cancel', cleanup);
        window.removeEventListener('focus', onWinFocus);
        armFocusSuppression(450);
        restoreAttrs();
      };
      const onWinFocus = () => {
        armFocusSuppression(550);
        setTimeout(cleanup, 600);
      };
      input.setAttribute('accept', 'image/*');
      input.removeAttribute('capture');
      input.addEventListener('change', cleanup, { once: true });
      input.addEventListener('cancel', cleanup, { once: true });
      window.addEventListener('focus', onWinFocus, { once: true });
      armFocusSuppression(900);
      origInputClick.call(input);
    };

    const pickImagesViaPasteFallback = (btn) => {
      if (!document.body) return;
      const temp = document.createElement('input');
      temp.type = 'file';
      temp.accept = 'image/*';
      temp.multiple = true;
      temp.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;';
      document.body.appendChild(temp);

      const removeTemp = () => {
        temp.removeEventListener('change', onChange);
        temp.removeEventListener('cancel', onCancel);
        window.removeEventListener('focus', onWinFocus);
        try { temp.remove(); } catch {}
      };
      const onCancel = () => {
        armFocusSuppression(450);
        removeTemp();
      };
      const onWinFocus = () => {
        armFocusSuppression(550);
        setTimeout(removeTemp, 600);
      };
      const onChange = () => {
        const files = temp.files ? Array.from(temp.files) : [];
        if (files.length > 0) {
          try {
            const target = findComposerEditable(btn) || document.querySelector?.('textarea, [contenteditable="true"], [role="textbox"]');
            if (target && typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
              const dt = new DataTransfer();
              for (const f of files) dt.items.add(f);
              const pasteEvent = new ClipboardEvent('paste', {
                bubbles: true,
                cancelable: true,
                clipboardData: dt,
              });
              target.dispatchEvent(pasteEvent);
            }
          } catch {}
        }
        removeTemp();
      };

      temp.addEventListener('change', onChange, { once: true });
      temp.addEventListener('cancel', onCancel, { once: true });
      window.addEventListener('focus', onWinFocus, { once: true });
      armFocusSuppression(900);
      origInputClick.call(temp);
    };

    const triggerDirectImageUpload = (btn) => {
      const existingInput = findFileInputForButton(btn);
      if (existingInput) {
        pickImagesWithInput(existingInput);
        return;
      }
      pickImagesViaPasteFallback(btn);
    };

    let lpTimer = null;
    let lpBtn = null;
    let lpPointerId = null;
    let lpStartX = 0;
    let lpStartY = 0;
    let lpReady = false;
    let lpFired = false;
    let lpSuppressClickUntil = 0;
    let lpSuppressBtn = null;
    let touchBtn = null;
    let touchId = null;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchMoved = false;
    let touchLongPressed = false;

    const resetLongPress = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
      if (lpBtn) {
        lpBtn.classList?.remove('agy-relay-lp-ready');
      }
      lpBtn = null;
      lpPointerId = null;
      lpReady = false;
      lpFired = false;
    };

    document.addEventListener(
      'pointerdown',
      (ev) => {
        try {
          if (isFileSheetOpen) return;
          if (ev.pointerType === 'mouse' && ev.button !== 0) return;
          const btn = findPlusButton(ev.target);
          if (!btn) return;
          resetLongPress();
          lpBtn = btn;
          lpPointerId = typeof ev.pointerId === 'number' ? ev.pointerId : null;
          lpStartX = ev.clientX || 0;
          lpStartY = ev.clientY || 0;
          lpTimer = setTimeout(() => {
            lpTimer = null;
            if (!lpBtn) return;
            lpReady = true;
            touchLongPressed = true;
            lpSuppressBtn = lpBtn;
            lpSuppressClickUntil = Date.now() + 950;
            lpBtn.classList?.add('agy-relay-lp-ready');
            try { navigator.vibrate?.(12); } catch {}
            // Defer triggerDirectImageUpload to pointerup so both Android Chrome
            // and iOS Safari have fresh transient user activation for <input type="file">.
          }, LONG_PRESS_MS);
        } catch {}
      },
      { capture: true, passive: true },
    );

    document.addEventListener(
      'pointermove',
      (ev) => {
        if (!lpBtn || lpReady) return;
        if (lpPointerId !== null && ev.pointerId !== lpPointerId) return;
        if (Math.hypot((ev.clientX || 0) - lpStartX, (ev.clientY || 0) - lpStartY) > LONG_PRESS_MOVE_PX) {
          resetLongPress();
        }
      },
      { capture: true, passive: true },
    );

    const onPointerEnd = (ev) => {
      if (!lpBtn) return;
      if (lpPointerId !== null && typeof ev.pointerId === 'number' && ev.pointerId !== lpPointerId) return;
      if (ev.type === 'pointerup' && lpReady && !lpFired) {
        const targetBtn = lpBtn;
        lpFired = true;
        lpSuppressBtn = targetBtn;
        lpSuppressClickUntil = Date.now() + 700;
        resetLongPress();
        triggerDirectImageUpload(targetBtn);
        return;
      }
      resetLongPress();
    };
    document.addEventListener('pointerup', onPointerEnd, { capture: true, passive: true });
    document.addEventListener('pointercancel', onPointerEnd, { capture: true, passive: true });

    document.addEventListener(
      'contextmenu',
      (ev) => {
        if (
          (lpBtn && ev.target && lpBtn.contains(ev.target)) ||
          (Date.now() < lpSuppressClickUntil && lpSuppressBtn && ev.target && lpSuppressBtn.contains(ev.target))
        ) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      true,
    );

    if (!isIOS) {
      // Prevent Android Chrome's native GestureDetector long-press haptic from
      // firing alongside navigator.vibrate(12), then synthesize tap click on touchend.
      document.addEventListener(
        'touchstart',
        (ev) => {
          try {
            if (isFileSheetOpen || !ev.touches || ev.touches.length !== 1) return;
            const btn = findPlusButton(ev.target);
            if (!btn) return;
            if (ev.cancelable) ev.preventDefault();
            const t = ev.touches[0];
            touchBtn = btn;
            touchId = t.identifier;
            touchStartX = t.clientX || 0;
            touchStartY = t.clientY || 0;
            touchMoved = false;
            touchLongPressed = false;
          } catch {}
        },
        { capture: true, passive: false },
      );

      document.addEventListener(
        'touchmove',
        (ev) => {
          if (!touchBtn || touchMoved || !ev.touches) return;
          for (let i = 0; i < ev.touches.length; i++) {
            const t = ev.touches[i];
            if (t.identifier === touchId) {
              if (Math.hypot((t.clientX || 0) - touchStartX, (t.clientY || 0) - touchStartY) > LONG_PRESS_MOVE_PX) {
                touchMoved = true;
              }
              return;
            }
          }
        },
        { capture: true, passive: true },
      );

      const onTouchEnd = (ev) => {
        if (!touchBtn) return;
        const targetBtn = touchBtn;
        const moved = touchMoved;
        const longPressed = touchLongPressed;
        touchBtn = null;
        touchId = null;
        touchMoved = false;
        touchLongPressed = false;
        if (
          ev.type === 'touchend' &&
          !moved &&
          !longPressed &&
          !(Date.now() < lpSuppressClickUntil && lpSuppressBtn === targetBtn)
        ) {
          lpSuppressBtn = targetBtn;
          lpSuppressClickUntil = Date.now() + 450;
          try { targetBtn.click(); } catch {}
        }
      };
      document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
      document.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: true });
    }

    document.addEventListener(
      'click',
      (ev) => {
        if (
          ev.isTrusted !== false &&
          Date.now() < lpSuppressClickUntil &&
          lpSuppressBtn &&
          (!ev.target || lpSuppressBtn.contains(ev.target))
        ) {
          lpSuppressClickUntil = 0;
          lpSuppressBtn = null;
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation?.();
        }
      },
      true,
    );

    HTMLInputElement.prototype.click = function(...args) {
      try {
        if (this && this.type === 'file') {
          armFocusSuppression(900);
          if (
            !this.hasAttribute('webkitdirectory') &&
            (!this.getAttribute('accept') || this.getAttribute('accept').trim() === '')
          ) {
            openMobileFileSheet(this);
            return;
          }
        }
      } catch {}
      return origInputClick.apply(this, args);
    };
  }
