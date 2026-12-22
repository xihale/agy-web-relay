import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { buildH2UpstreamHeaders, createFastUsageReader, injectMobileHead, shouldPatchSpaHtml } from './agy-web-relay.mjs';
import { createConvoSnapshotCache } from './lib/convo-snapshot.mjs';
import { getDiskCacheKey, pruneStaleDiskCache } from './lib/static-cache.mjs';
import { MOBILE_CSS, MOBILE_JS, SW_JS } from './mobile-assets.mjs';
import { createWebPushManager } from './web-push.mjs';
import { deflateWsPayload, inflateWsPayload } from './ws-deflate-bridge.mjs';

test('SW_JS and MOBILE_JS parse cleanly', () => {
  assert.doesNotThrow(() => new vm.Script(SW_JS, { filename: 'sw.js' }));
  assert.doesNotThrow(() => new vm.Script(MOBILE_JS, { filename: 'relay-mobile.js' }));
});

test('shouldPatchSpaHtml and injectMobileHead patch / and /c/<uuid> SPA shells', () => {
  const spaHtml =
    '<!doctype html><html><head><script>window.__APP_CONFIG__ = {"csrfToken":"abc"};</script><script src="/main.js"></script></head><body></body></html>';
  assert.equal(shouldPatchSpaHtml('/', spaHtml, false), true);
  assert.equal(shouldPatchSpaHtml('/c/00000000-0000-4000-8000-000000000001', spaHtml, false), true);
  assert.equal(shouldPatchSpaHtml('/c/00000000-0000-4000-8000-000000000001', spaHtml, true), false);
  assert.equal(shouldPatchSpaHtml('/main.js', spaHtml, false), false);
  assert.equal(shouldPatchSpaHtml('/c/foo', '<html><body>Plain page</body></html>', false), false);

  const patched = injectMobileHead(
    spaHtml,
    { '/main.js': 'v123', '/jetbox.css': 'v456', '/compiled_tailwind.css': 'v789' },
    { css: 'body{margin:0}', js: MOBILE_JS },
  );
  assert.ok(patched.includes('data-agy-relay="mobile-js"'));
  assert.ok(patched.includes('/main.js?v=v123'));
  assert.ok(patched.includes('__agyRelayMobileInit'));
});

test('SW_JS notificationclick posts AGY_OPEN_CASCADE to SPA tab, navigates /push tab, and opens window when none', async () => {
  const listeners = new Map();
  const makeSelf = (clientsList) => {
    const opened = [];
    const selfObj = {
      location: { origin: 'https://relay.example:8421' },
      clients: {
        matchAll: async () => clientsList,
        openWindow: async (url) => {
          opened.push(url);
        },
      },
      addEventListener: (type, fn) => listeners.set(type, fn),
    };
    return { selfObj, opened };
  };

  // Case 1: SPA tab + /push tab exist -> prefers SPA tab, uses postMessage, no navigate
  {
    const spaMessages = [];
    let spaNavigated = 0;
    let spaFocused = 0;
    let pushNavigated = 0;
    const spaClient = {
      url: 'https://relay.example:8421/',
      focus: async () => {
        spaFocused++;
      },
      navigate: async () => {
        spaNavigated++;
      },
      postMessage: (msg) => spaMessages.push(msg),
    };
    const pushClient = {
      url: 'https://relay.example:8421/push',
      focus: async () => {},
      navigate: async () => {
        pushNavigated++;
      },
      postMessage: () => {},
    };
    const { selfObj } = makeSelf([pushClient, spaClient]);
    vm.runInNewContext(SW_JS, { self: selfObj, URL, caches: {}, Headers, Response, Request, fetch: async () => {} });
    const handler = listeners.get('notificationclick');
    assert.equal(typeof handler, 'function');

    let waitPromise = null;
    handler({
      notification: {
        close: () => {},
        data: { cascadeId: 'cid-123', url: '/c/cid-123' },
      },
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    assert.equal(spaFocused, 1);
    assert.equal(spaNavigated, 0);
    assert.equal(pushNavigated, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(spaMessages)), [
      { type: 'AGY_OPEN_CASCADE', cascadeId: 'cid-123', url: 'https://relay.example:8421/c/cid-123' },
    ]);
  }

  // Case 2: Only /push tab exists -> navigates it to targetUrl
  {
    const navigated = [];
    const pushClient = {
      url: 'https://relay.example:8421/push',
      focus: async () => {},
      navigate: async (u) => {
        navigated.push(u);
      },
      postMessage: () => {},
    };
    listeners.clear();
    const { selfObj } = makeSelf([pushClient]);
    vm.runInNewContext(SW_JS, { self: selfObj, URL, caches: {}, Headers, Response, Request, fetch: async () => {} });
    let waitPromise = null;
    listeners.get('notificationclick')({
      notification: { close: () => {}, data: { cascadeId: 'cid-456', url: '/c/cid-456' } },
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    assert.deepEqual(JSON.parse(JSON.stringify(navigated)), ['https://relay.example:8421/c/cid-456']);
  }

  // Case 3: No window client -> calls openWindow
  {
    listeners.clear();
    const { selfObj, opened } = makeSelf([]);
    vm.runInNewContext(SW_JS, { self: selfObj, URL, caches: {}, Headers, Response, Request, fetch: async () => {} });
    let waitPromise = null;
    listeners.get('notificationclick')({
      notification: { close: () => {}, data: { cascadeId: 'cid-789', url: '/c/cid-789' } },
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    assert.deepEqual(JSON.parse(JSON.stringify(opened)), ['https://relay.example:8421/c/cid-789']);
  }
});

test('MOBILE_JS nativeNotifications.onClicked handles AGY_OPEN_CASCADE and replays early clicks without reload', async () => {
  const swListeners = new Map();
  let assignedUrls = [];
  const timers = new Set();
  const trackTimeout = (fn, ms, ...args) => {
    const id = setTimeout(fn, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };

  class FakeWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
        this.reason = init.reason ?? '';
        this.wasClean = init.wasClean ?? true;
      }
    },
    TextDecoder,
    TextEncoder,
    Response,
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    queueMicrotask,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    localStorage: {
      length: 0,
      key: () => null,
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        addEventListener: (type, fn) => swListeners.set(type, fn),
        ready: new Promise(() => {}),
      },
    },
    document: {
      readyState: 'complete',
      head: { appendChild: () => {} },
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, append: () => {} }),
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: () => null,
      getElementsByTagName: () => [],
      visibilityState: 'visible',
    },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: 'https://relay.example:8421/',
      pathname: '/',
      search: '',
      assign: (u) => assignedUrls.push(u),
    },
    WebSocket: FakeWebSocket,
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);

    const swMessage = swListeners.get('message');
    assert.equal(typeof swMessage, 'function');

    // Early arrival before main.js registers onClicked
    swMessage({
      data: { type: 'AGY_OPEN_CASCADE', cascadeId: 'early-id', url: 'https://relay.example:8421/c/early-id' },
    });

    const received = [];
    const off = sandbox.nativeNotifications.onClicked((ev) => received.push(ev));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ cascadeId: 'early-id' }]);

    // Live arrival after listener registered
    swMessage({
      data: { type: 'AGY_OPEN_CASCADE', url: 'https://relay.example:8421/c/live-id' },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ cascadeId: 'early-id' }, { cascadeId: 'live-id' }]);
    assert.equal(assignedUrls.length, 0);
    off();
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

test('MOBILE_JS WebTransportWebSocket transparently falls back to NativeWebSocket when WT rejects before open', async () => {
  const createdNativeSockets = [];
  const timers = new Set();
  const trackTimeout = (fn, ms, ...args) => {
    const id = setTimeout(fn, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };

  class FakeNativeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      createdNativeSockets.push(this);
      trackTimeout(() => {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 15);
    }
    send(d) {
      this.sent.push(d);
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }

  class FailingWebTransport {
    constructor() {
      this.ready = Promise.reject(new Error('QUIC blocked'));
      this.closed = new Promise(() => {});
    }
    close() {}
  }

  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
        this.reason = init.reason ?? '';
        this.wasClean = init.wasClean ?? true;
      }
    },
    TextDecoder,
    TextEncoder,
    DecompressionStream: class {},
    WebTransport: FailingWebTransport,
    WebSocket: FakeNativeWS,
    Response,
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    queueMicrotask,
    localStorage: { length: 0, key: () => null, getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: {},
    document: { readyState: 'loading', addEventListener: () => {} },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: 'https://relay.example:8421/',
      pathname: '/',
      search: '',
    },
    fetch: async () => new Response(null, { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);

    const ws = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    let opens = 0;
    let closes = 0;
    let errors = 0;
    ws.addEventListener('open', () => opens++);
    ws.addEventListener('close', () => closes++);
    ws.addEventListener('error', () => errors++);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(opens, 1);
    assert.equal(closes, 0);
    assert.equal(errors, 0);
    assert.equal(ws.readyState, 1);
    assert.equal(sandbox.__agyActiveTransport, 'websocket-tcp');
    ws.send('hello');
    assert.equal(createdNativeSockets.at(-1).sent.includes('hello'), true);
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

test('createFastUsageReader aggregates JSON ledger records matching UsageLedger schema and invalidates modified files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-usage-'));
  const scope = crypto.createHash('sha256').update('test@example.com').digest('hex');
  const scopeDir = path.join(tmpDir, scope);
  fs.mkdirSync(scopeDir, { recursive: true });

  const fileA = path.join(scopeDir, `${'a'.repeat(64)}.json`);
  const fileB = path.join(scopeDir, `${'b'.repeat(64)}.json`);
  const t1 = Date.parse('2026-11-27T01:00:00.000Z');
  const t2 = Date.parse('2026-11-26T01:00:00.000Z');

  fs.writeFileSync(
    fileA,
    JSON.stringify({
      schema: 1,
      account: scope,
      records: [
        { id: '1'.repeat(64), at: t1, model: 'Model A', uncached: 100, cacheRead: 200, cacheWrite: 50, output: 25, partial: false },
        { id: '2'.repeat(64), at: null, model: 'Model B', uncached: 10, cacheRead: 0, cacheWrite: 0, output: 5, partial: true },
      ],
    }),
  );
  fs.writeFileSync(
    fileB,
    JSON.stringify({
      schema: 1,
      account: scope,
      records: [
        { id: '1'.repeat(64), at: t1, model: 'Model A', uncached: 120, cacheRead: 200, cacheWrite: 50, output: 25, partial: false },
        { id: '3'.repeat(64), at: t2, model: 'Model A', uncached: 40, cacheRead: 10, cacheWrite: 0, output: 10, partial: false },
      ],
    }),
  );

  try {
    const reader = createFastUsageReader({ directory: tmpDir, timeZone: 'Asia/Shanghai' });
    const s1 = await reader.summary(scope, t1);
    assert.equal(s1.accountKey, scope);
    assert.equal(s1.today, '2026-11-27');
    assert.equal(s1.requests, 3);
    assert.equal(s1.todayTokens, 395); // deduplicated max for id 1...1
    assert.equal(s1.unknownTokens, 15);
    assert.equal(s1.unknownRequests, 1);
    assert.equal(s1.partialRequests, 1);
    assert.equal(s1.totalTokens, 395 + 60 + 15);
    assert.deepEqual(s1.models, ['Model A', 'Model B']);

    // Modify fileA and forceRefresh
    fs.writeFileSync(
      fileA,
      JSON.stringify({
        schema: 1,
        account: scope,
        records: [
          { id: '1'.repeat(64), at: t1, model: 'Model A', uncached: 100, cacheRead: 200, cacheWrite: 50, output: 25, partial: false },
          { id: '2'.repeat(64), at: null, model: 'Model B', uncached: 10, cacheRead: 0, cacheWrite: 0, output: 5, partial: true },
          { id: '4'.repeat(64), at: t1, model: 'Model B', uncached: 20, cacheRead: 0, cacheWrite: 0, output: 5, partial: false },
        ],
      }),
    );
    const s2 = await reader.summary(scope, t1, { forceRefresh: true });
    assert.equal(s2.requests, 4);
    assert.equal(s2.todayTokens, 420);

    // SQLite presence triggers null fallback
    fs.writeFileSync(path.join(scopeDir, `${'c'.repeat(64)}.sqlite`), '');
    const s3 = await reader.summary(scope, t1, { forceRefresh: true });
    assert.equal(s3, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SW_JS caches SPA App Shell on navigate, revalidates with AGY_CSRF_UPDATED, and caches context plugin', async () => {
  const listeners = new Map();
  const cacheStore = new Map();
  const clientMessages = [];
  let fetchCalls = 0;

  const makeCacheResp = (body, headersObj) => ({
    status: 200,
    headers: new Headers(headersObj),
    clone() {
      return makeCacheResp(body, headersObj);
    },
    text: async () => body,
  });

  const fakeCache = {
    match: async (k) => cacheStore.get(k) || null,
    put: async (k, v) => {
      cacheStore.set(k, v);
    },
    delete: async (k) => cacheStore.delete(k),
    keys: async () => [],
  };

  let shellVersion = 1;
  const selfObj = {
    location: { origin: 'https://relay.example:8421' },
    clients: {
      matchAll: async () => [
        {
          url: 'https://relay.example:8421/c/abc',
          postMessage: (m) => clientMessages.push(m),
        },
      ],
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
  };

  vm.runInNewContext(SW_JS, {
    self: selfObj,
    URL,
    Headers,
    Response,
    Request,
    caches: { open: async () => fakeCache },
    fetch: async (input) => {
      fetchCalls++;
      const urlStr = typeof input === 'string' ? input : input.url;
      if (urlStr === '/') {
        const html = `<html><head><script>window.__APP_CONFIG__={"csrfToken":"tok-${shellVersion}"};</script></head></html>`;
        return makeCacheResp(html, {
          'content-type': 'text/html; charset=utf-8',
          'x-agy-shell-hash': `hash-v${shellVersion}`,
        });
      }
      return makeCacheResp('/* context */', { 'content-type': 'application/javascript', etag: '"ctx-1"' });
    },
  });

  const onFetch = listeners.get('fetch');
  assert.equal(typeof onFetch, 'function');

  // 1. Non-SPA routes (/push, /setup, .js not in CACHE_PATHS) are NOT intercepted
  for (const p of ['/push', '/setup', '/other-bundle.js']) {
    let called = false;
    onFetch({
      request: { method: 'GET', mode: 'navigate', url: `https://relay.example:8421${p}` },
      respondWith: () => {
        called = true;
      },
      waitUntil: () => {},
    });
    assert.equal(called, false, `Expected ${p} not to be intercepted`);
  }

  // 2. Context plugin is in CACHE_PATHS and intercepted
  {
    let respPromise = null;
    const waits = [];
    onFetch({
      request: { method: 'GET', mode: 'no-cors', url: 'https://relay.example:8421/relay-plugin/antigravity-context.js' },
      respondWith: (p) => {
        respPromise = p;
      },
      waitUntil: (p) => waits.push(p),
    });
    assert.ok(respPromise);
    const r = await respPromise;
    assert.equal(r.status, 200);
    await Promise.all(waits);
  }

  // 3. First navigate to /c/<uuid> fetches '/' and populates /__agy_app_shell
  {
    let respPromise = null;
    const waits = [];
    onFetch({
      request: { method: 'GET', mode: 'navigate', url: 'https://relay.example:8421/c/00000000-0000-4000-8000-000000000001' },
      respondWith: (p) => {
        respPromise = p;
      },
      waitUntil: (p) => waits.push(p),
    });
    const r1 = await respPromise;
    assert.equal(r1.headers.get('x-agy-shell-hash'), 'hash-v1');
    await Promise.all(waits);
    assert.ok(cacheStore.has('/__agy_app_shell'));
  }

  // 4. Second navigate returns cached v1 immediately and background revalidation sees v2 -> broadcasts AGY_CSRF_UPDATED
  {
    shellVersion = 2;
    const callsBefore = fetchCalls;
    let respPromise = null;
    const waits = [];
    onFetch({
      request: { method: 'GET', mode: 'navigate', url: 'https://relay.example:8421/c/11111111-1111-1111-1111-111111111111' },
      respondWith: (p) => {
        respPromise = p;
      },
      waitUntil: (p) => waits.push(p),
    });
    const r2 = await respPromise;
    assert.equal(r2.headers.get('x-agy-shell-hash'), 'hash-v1');
    await Promise.all(waits);
    assert.equal(fetchCalls, callsBefore + 1);
    assert.deepEqual(JSON.parse(JSON.stringify(clientMessages)), [{ type: 'AGY_CSRF_UPDATED', csrfToken: 'tok-2' }]);
  }
});

test('MOBILE_JS cold-boot prefetch, 0ms snapshot delivery, AGY_CSRF_UPDATED, and 450ms standby recovery', async () => {
  const swListeners = new Map();
  const docListeners = new Map();
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms, ...args) => {
    const id = setTimeout(fn, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const nativeSockets = [];
  class FakeNativeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.autoRespond = true;
      nativeSockets.push(this);
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 5);
    }
    send(raw) {
      this.sent.push(raw);
      if (!this.autoRespond || typeof raw !== 'string') return;
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'start' && String(msg.procedure).includes('StreamAgentStateUpdates')) {
          trackTimeout(() => {
            if (this.readyState !== 1) return;
            const payload = { conversationId: msg.payload?.conversationId, status: 'IDLE', tag: msg.streamId };
            this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ streamId: msg.streamId, type: 'data', payload }) }));
          }, 5);
        }
      } catch {}
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }

  let nowOffset = 0;
  class FakeDate extends Date {
    static now() {
      return Date.now() + nowOffset;
    }
  }

  const cid = '00000000-0000-4000-8000-000000000001';
  const lsStore = new Map([['agy_session_csrf_token', 'old-csrf']]);
  const sandbox = {
    Date: FakeDate,
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
        this.reason = init.reason ?? '';
        this.wasClean = init.wasClean ?? true;
      }
    },
    TextDecoder,
    TextEncoder,
    Response,
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    setInterval: trackInterval,
    clearInterval: trackClearInterval,
    queueMicrotask,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    __APP_CONFIG__: { csrfToken: 'boot-csrf' },
    localStorage: {
      length: 0,
      key: () => null,
      getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
      setItem: (k, v) => lsStore.set(k, v),
      removeItem: (k) => lsStore.delete(k),
    },
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        addEventListener: (type, fn) => swListeners.set(type, fn),
        ready: new Promise(() => {}),
      },
    },
    document: {
      readyState: 'complete',
      head: { appendChild: () => {} },
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, append: () => {} }),
      addEventListener: (type, fn) => docListeners.set(type, fn),
      querySelector: () => null,
      getElementById: () => null,
      getElementsByTagName: () => [],
      visibilityState: 'visible',
    },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: `https://relay.example:8421/c/${cid}`,
      pathname: `/c/${cid}`,
      search: '',
      assign: () => {},
    },
    WebSocket: FakeNativeWS,
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);

    // Wait for early socket to open + cold-boot prefetch to complete & cancel
    await new Promise((r) => setTimeout(r, 35));
    const earlyNative = nativeSockets[0];
    assert.ok(earlyNative.sent.some((s) => s.includes('__agy_pre_') && s.includes('StreamAgentStateUpdates')));
    assert.ok(earlyNative.sent.some((s) => s.includes('"type":"cancel"') && s.includes('__agy_pre_')));

    // Claim early socket as main.js would
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const received = [];
    sock.addEventListener('message', (ev) => received.push(JSON.parse(ev.data)));
    await new Promise((r) => setTimeout(r, 5));
    // Ensure prefetch frames were suppressed from main.js
    assert.equal(received.length, 0);

    // Now send real StreamAgentStateUpdates start -> cached snapshot arrives on microtask (0ms)
    earlyNative.autoRespond = false; // prevent server echo so only 0ms cache injection triggers first
    sock.send(
      JSON.stringify({
        streamId: 'real-1',
        type: 'start',
        procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
        stream: true,
        payload: { conversationId: cid },
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(received.length, 1);
    assert.equal(received[0].streamId, 'real-1');
    assert.equal(received[0].payload.conversationId, cid);

    // AGY_CSRF_UPDATED updates __APP_CONFIG__ and localStorage
    swListeners.get('message')({ data: { type: 'AGY_CSRF_UPDATED', csrfToken: 'fresh-csrf-99' } });
    assert.equal(sandbox.__APP_CONFIG__.csrfToken, 'fresh-csrf-99');
    assert.equal(lsStore.get('agy_session_csrf_token'), 'fresh-csrf-99');

    // Simulate background (>8s) -> visible resume with dead socket (no pong) -> hot-swap to open standby & replay streams without closing!
    const visHandler = docListeners.get('visibilitychange');
    assert.equal(typeof visHandler, 'function');
    let closedCount = 0;
    sock.addEventListener('close', () => closedCount++);
    sandbox.document.visibilityState = 'hidden';
    visHandler();
    nowOffset += 10_000;
    sandbox.document.visibilityState = 'visible';
    visHandler();
    assert.ok(earlyNative.sent.some((s) => s.includes('"type":"ping"') && s.includes('__agy_probe_')));
    assert.equal(nativeSockets.length, 2); // standby socket prewarmed in parallel
    await new Promise((r) => setTimeout(r, 660));
    assert.equal(closedCount, 0);
    assert.equal(sock.readyState, 1);
    const hotDonor = nativeSockets[1];
    assert.ok(hotDonor.sent.some((s) => s.includes('"streamId":"real-1"') && s.includes('StreamAgentStateUpdates')));

    // Reply arriving on the swapped donor transport delivers cleanly through sock!
    hotDonor.onmessage(new MessageEvent('message', {
      data: JSON.stringify({ streamId: 'real-1', type: 'data', payload: { conversationId: cid, replayed: true } }),
    }));
    await new Promise((r) => setTimeout(r, 5));
    assert.ok(received.some((m) => m.streamId === 'real-1' && m.payload?.replayed === true));
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_CSS includes #root:empty instant visual shell', () => {
  assert.ok(MOBILE_CSS.includes('#root:empty'));
  assert.ok(MOBILE_CSS.includes('#root:empty::before'));
  assert.ok(MOBILE_CSS.includes('agy-boot-spin'));
});

test('MOBILE_JS boot prefetch merges JetboxSubscribeToSummaries, adopts live stream, serves GetUserStatus in 0ms, and persists WT cooldown', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms, ...args) => {
    const id = setTimeout(fn, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const nativeSockets = [];
  class FakeNativeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      nativeSockets.push(this);
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 5);
    }
    send(raw) {
      this.sent.push(raw);
      if (typeof raw !== 'string') return;
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'start' && msg.streamId === '__agy_pre_user') {
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_pre_user', type: 'data', payload: { userStatus: { name: 'Tester' } } }) }));
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_pre_user', type: 'end', statusCode: 200 }) }));
        } else if (msg.type === 'start' && msg.streamId === '__agy_pre_sum') {
          // Emit 3 multi-frame chunks including an overwrite and a delete
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_pre_sum', type: 'data', payload: { updates: { a: { v: 1 }, b: { v: 1 } } } }) }));
          this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_pre_sum', type: 'data', payload: { updates: { a: { v: 2 }, c: { v: 3 } }, deletes: ['b'] } }) }));
        }
      } catch {}
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }

  let wtConstructed = 0;
  class FailingWebTransport {
    constructor() {
      wtConstructed++;
      this.ready = Promise.reject(new Error('QUIC blocked'));
      this.closed = new Promise(() => {});
    }
    close() {}
  }

  const lsMap = new Map();
  const makeSandbox = () => {
    const sb = {
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent: class CloseEvent extends Event {
        constructor(type, init = {}) {
          super(type);
          this.code = init.code ?? 1000;
          this.reason = init.reason ?? '';
          this.wasClean = init.wasClean ?? true;
        }
      },
      TextDecoder,
      TextEncoder,
      DecompressionStream: class {},
      WebTransport: FailingWebTransport,
      WebSocket: FakeNativeWS,
      Response,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      setInterval: trackInterval,
      clearInterval: trackClearInterval,
      queueMicrotask,
      requestAnimationFrame: (fn) => trackTimeout(fn, 0),
      __APP_CONFIG__: { csrfToken: 'boot-csrf' },
      localStorage: {
        length: 0,
        key: () => null,
        getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
        setItem: (k, v) => lsMap.set(k, String(v)),
        removeItem: (k) => lsMap.delete(k),
      },
      navigator: {},
      document: {
        readyState: 'complete',
        head: { appendChild: () => {} },
        documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
        createElement: () => ({ setAttribute: () => {}, append: () => {} }),
        addEventListener: () => {},
        querySelector: () => null,
        getElementById: () => null,
        getElementsByTagName: () => [],
        visibilityState: 'visible',
      },
      location: {
        protocol: 'https:',
        host: 'relay.example:8421',
        origin: 'https://relay.example:8421',
        href: 'https://relay.example:8421/',
        pathname: '/',
        search: '',
      },
      fetch: async () => new Response('{}', { status: 200 }),
      addEventListener: () => {},
    };
    sb.window = sb;
    sb.top = sb;
    return sb;
  };

  try {
    // Boot 1: WT fails -> persisted in localStorage, fallback WS opens and runs boot prefetches
    const sb1 = makeSandbox();
    vm.runInNewContext(MOBILE_JS, sb1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(wtConstructed, 1);
    assert.ok(Number(lsMap.get('agy_relay_wt_fail_until')) > Date.now());

    const rawSock = nativeSockets[0];
    assert.ok(rawSock.sent.some((s) => s.includes('__agy_pre_user') && s.includes('GetUserStatus')));
    assert.ok(rawSock.sent.some((s) => s.includes('__agy_pre_sum') && s.includes('JetboxSubscribeToSummaries')));

    const sock = new sb1.WebSocket('wss://relay.example:8421/connect-websocket');
    const msgs = [];
    sock.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(msgs.length, 0); // Prefetch frames suppressed before adoption

    const sentBeforeAdopt = rawSock.sent.length;
    // 1. GetUserStatus -> 0ms cached hit, no network send
    sock.send(JSON.stringify({ streamId: 'real-u', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/GetUserStatus', stream: false, payload: {} }));
    // 2. JetboxSubscribeToSummaries({}) -> adopted, 1 merged frame delivered, no duplicate start
    sock.send(JSON.stringify({ streamId: 'real-sum', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries', stream: true, payload: {} }));
    // 3. JetboxSubscribeToSummaries({ backend: 2 }) -> NOT adopted, sent normally
    sock.send(JSON.stringify({ streamId: 'real-sum-b2', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries', stream: true, payload: { backend: 2 } }));

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rawSock.sent.length, sentBeforeAdopt + 1);
    assert.ok(rawSock.sent.at(-1).includes('real-sum-b2'));

    const userData = msgs.find((m) => m.streamId === 'real-u' && m.type === 'data');
    const userEnd = msgs.find((m) => m.streamId === 'real-u' && m.type === 'end');
    assert.deepEqual(JSON.parse(JSON.stringify(userData.payload)), { userStatus: { name: 'Tester' } });
    assert.equal(userEnd.statusCode, 200);

    const sumFrames = msgs.filter((m) => m.streamId === 'real-sum' && m.type === 'data');
    assert.equal(sumFrames.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(sumFrames[0].payload)), {
      updates: { a: { v: 2 }, c: { v: 3 } },
      deletes: ['b'],
    });

    // Live incremental update arrives on __agy_pre_sum -> rewritten to real-sum
    rawSock.onmessage(new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_pre_sum', type: 'data', payload: { updates: { d: { v: 4 } } } }) }));
    const liveRewritten = msgs.find((m) => m.streamId === 'real-sum' && m.payload?.updates?.d);
    assert.equal(liveRewritten.payload.updates.d.v, 4);

    // Cancel real-sum -> rewritten back to __agy_pre_sum on wire
    sock.send(JSON.stringify({ streamId: 'real-sum', type: 'cancel' }));
    assert.ok(rawSock.sent.at(-1).includes('"streamId":"__agy_pre_sum"') && rawSock.sent.at(-1).includes('"type":"cancel"'));

    // Boot 2: WT cooldown persisted -> skips WebTransport immediately (wtConstructed stays 1)
    const sb2 = makeSandbox();
    vm.runInNewContext(MOBILE_JS, sb2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(wtConstructed, 1);
    assert.equal(sb2.__agyWtDisabled, true);
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('modular entrypoints re-export all public APIs', async () => {
  const relayMod = await import('./agy-web-relay.mjs');
  const expectedRelayExports = [
    'buildH2UpstreamHeaders',
    'createAuth',
    'createFastUsageReader',
    'createStaticAssetEntry',
    'etagVersionTag',
    'injectCsrfToken',
    'injectMobileHead',
    'matchesIfNoneMatch',
    'parseArgs',
    'parseLocalProxyTarget',
    'pickEncoding',
    'printHelp',
    'rewriteLocalHtml',
    'shouldPatchSpaHtml',
  ];
  for (const name of expectedRelayExports) {
    assert.equal(typeof relayMod[name], 'function', `Missing export ${name} on agy-web-relay.mjs`);
  }

  const assetsMod = await import('./mobile-assets.mjs');
  for (const name of ['MANIFEST_JSON', 'MOBILE_CSS', 'MOBILE_JS', 'SW_JS']) {
    assert.equal(typeof assetsMod[name], 'string', `Missing string export ${name} on mobile-assets.mjs`);
    assert.ok(assetsMod[name].length > 0, `Empty export ${name}`);
  }
  for (const name of ['ICON_192', 'ICON_512']) {
    assert.ok(Buffer.isBuffer(assetsMod[name]), `Missing Buffer export ${name}`);
  }
  for (const name of ['renderSetupHtml', 'renderPushHtml']) {
    assert.equal(typeof assetsMod[name], 'function', `Missing function export ${name}`);
  }
});

test('IndexedDB cold-start cache hydrates boot & convo streams immediately and handles compaction/eviction', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms = 0, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  function createMockIndexedDB(initialRecords = []) {
    const stores = new Map();
    const snapMap = new Map(initialRecords.map((r) => [r.key, r]));
    stores.set('snapshots', snapMap);
    const reqWrap = (run) => {
      const req = { result: undefined, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => run(req));
      return req;
    };
    const db = {
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore: (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return {};
      },
      close: () => {},
      transaction: (name) => {
        const map = stores.get(name) || new Map();
        const tx = { oncomplete: null, onerror: null, onabort: null };
        const store = {
          get: (k) => reqWrap((req) => { req.result = map.get(k); req.onsuccess?.(); }),
          put: (v) => reqWrap((req) => { map.set(v.key, v); req.result = v.key; req.onsuccess?.(); }),
          delete: (k) => reqWrap((req) => { map.delete(k); req.onsuccess?.(); }),
          getAllKeys: () => reqWrap((req) => { req.result = Array.from(map.keys()); req.onsuccess?.(); }),
          getAll: () => reqWrap((req) => { req.result = Array.from(map.values()); req.onsuccess?.(); }),
        };
        tx.objectStore = () => store;
        trackTimeout(() => tx.oncomplete?.(), 5);
        return tx;
      },
    };
    return {
      stores,
      indexedDB: {
        open: () => reqWrap((req) => {
          req.result = db;
          req.onupgradeneeded?.();
          req.onsuccess?.();
        }),
      },
    };
  }

  class SilentFakeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 2);
    }
    send(raw) {
      this.sent.push(raw);
    }
    close() {
      this.readyState = 3;
    }
  }

  try {
    // 1. Unit check on client/idb-cache.js directly: compactSummaries & max-8 convo eviction & graceful fallback
    const idbSrc = fs.readFileSync(path.join(import.meta.dirname, 'client/idb-cache.js'), 'utf8');
    const mock1 = createMockIndexedDB();
    const idbSandbox = {
      indexedDB: mock1.indexedDB,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      Date,
      Map,
      Set,
      Promise,
    };
    const cache = vm.runInNewContext(`${idbSrc}; agyIdbCache;`, idbSandbox);

    const manyUpdates = {};
    for (let i = 0; i < 180; i++) {
      manyUpdates[`s-${i}`] = {
        notFullyIdle: i === 5 || i === 12,
        waitingSteps: i === 25 ? [{ id: 'w1' }] : [],
        lastModifiedTime: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T${String(Math.floor(i / 28)).padStart(2, '0')}:00:00Z`,
      };
    }
    const compacted = cache.compactSummaries(manyUpdates, 150);
    assert.equal(Object.keys(compacted.updates).length, 150);
    assert.ok(compacted.updates['s-5'] && compacted.updates['s-12'] && compacted.updates['s-25']);

    for (let i = 1; i <= 10; i++) {
      cache.putDebounced(`convo:c-${i}`, { cascadeId: `c-${i}`, n: i }, 0);
      await new Promise((r) => setTimeout(r, 12));
    }
    const snapMap = mock1.stores.get('snapshots');
    const remainingConvos = Array.from(snapMap.keys()).filter((k) => k.startsWith('convo:'));
    assert.ok(remainingConvos.length <= 8, `Expected <=8 cached convos, got ${remainingConvos.length}`);
    assert.ok(snapMap.has('convo:c-10'));

    // 2. Full MOBILE_JS boot hydration test with pre-populated IDB and a silent server
    const bootCid = '00000000-0000-4000-8000-000000000001';
    const secondCid = '11111111-1111-1111-1111-111111111111';
    const now = Date.now();
    const mock2 = createMockIndexedDB([
      { key: 'boot:userStatus', data: { userStatus: { name: 'IDBUser' } }, updatedAt: now },
      { key: 'boot:summaries', data: { updates: { [bootCid]: { title: 'Cached Title' } } }, updatedAt: now },
      { key: `convo:${bootCid}`, data: { cascadeId: bootCid, steps: [{ id: 'step-cached' }] }, updatedAt: now },
      { key: `convo:${secondCid}`, data: { cascadeId: secondCid, steps: [{ id: 'step-async' }] }, updatedAt: now },
    ]);

    let sockRef = null;
    class CapturingSilentWS extends SilentFakeWS {
      constructor(url) {
        super(url);
        sockRef = this;
      }
    }

    const lsMap = new Map();
    const makeBootSandbox = (idbImpl) => {
      const sb = {
        URL,
        Event,
        EventTarget,
        MessageEvent,
        CloseEvent: class CloseEvent extends Event {
          constructor(type, init = {}) {
            super(type);
            this.code = init.code ?? 1000;
          }
        },
        TextDecoder,
        TextEncoder,
        DecompressionStream: class {},
        WebSocket: CapturingSilentWS,
        Response,
        indexedDB: idbImpl,
        setTimeout: trackTimeout,
        clearTimeout: trackClearTimeout,
        setInterval: trackInterval,
        clearInterval: trackClearInterval,
        queueMicrotask,
        requestAnimationFrame: (fn) => trackTimeout(fn, 0),
        __APP_CONFIG__: { csrfToken: 'boot-csrf' },
        localStorage: {
          length: 0,
          key: () => null,
          getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
          setItem: (k, v) => lsMap.set(k, String(v)),
          removeItem: (k) => lsMap.delete(k),
        },
        navigator: {},
        document: {
          readyState: 'complete',
          head: { appendChild: () => {} },
          documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
          createElement: () => ({ setAttribute: () => {}, append: () => {} }),
          addEventListener: () => {},
          querySelector: () => null,
          getElementById: () => null,
          getElementsByTagName: () => [],
          visibilityState: 'visible',
        },
        location: {
          protocol: 'https:',
          host: 'relay.example:8421',
          origin: 'https://relay.example:8421',
          href: `https://relay.example:8421/c/${bootCid}`,
          pathname: `/c/${bootCid}`,
          search: '',
        },
        fetch: async () => new Response('{}', { status: 200 }),
        addEventListener: () => {},
      };
      sb.window = sb;
      sb.top = sb;
      return sb;
    };

    const sb = makeBootSandbox(mock2.indexedDB);
    vm.runInNewContext(MOBILE_JS, sb);
    await new Promise((r) => setTimeout(r, 25));

    const sock = new sb.WebSocket('wss://relay.example:8421/connect-websocket');
    const msgs = [];
    sock.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));

    sock.send(JSON.stringify({ streamId: 'u1', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/GetUserStatus', stream: false, payload: {} }));
    sock.send(JSON.stringify({ streamId: 's1', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries', stream: true, payload: {} }));
    sock.send(JSON.stringify({ streamId: 'c1', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates', stream: true, payload: { conversationId: bootCid } }));
    sock.send(JSON.stringify({ streamId: 'c2', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates', stream: true, payload: { conversationId: secondCid } }));

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(msgs.find((m) => m.streamId === 'u1' && m.type === 'data')?.payload?.userStatus?.name, 'IDBUser');
    assert.equal(msgs.find((m) => m.streamId === 's1' && m.type === 'data')?.payload?.updates?.[bootCid]?.title, 'Cached Title');
    assert.equal(msgs.find((m) => m.streamId === 'c1' && m.type === 'data')?.payload?.steps?.[0]?.id, 'step-cached');
    assert.equal(msgs.find((m) => m.streamId === 'c2' && m.type === 'data')?.payload?.steps?.[0]?.id, 'step-async');

    // Fresh server response updates IDB via putDebounced
    sockRef.onmessage(new MessageEvent('message', {
      data: JSON.stringify({
        streamId: 'c1',
        type: 'data',
        payload: { cascadeId: bootCid, steps: [{ id: 'step-fresh' }] },
      }),
    }));
    await new Promise((r) => setTimeout(r, 310));
    assert.equal(mock2.stores.get('snapshots').get(`convo:${bootCid}`)?.data?.steps?.[0]?.id, 'step-fresh');

    // 3. Missing / throwing indexedDB degrades gracefully without error
    assert.doesNotThrow(() => vm.runInNewContext(MOBILE_JS, makeBootSandbox(undefined)));
    assert.doesNotThrow(() => vm.runInNewContext(MOBILE_JS, makeBootSandbox({ open: () => { throw new Error('IDB blocked'); } })));
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('createConvoSnapshotCache extracts first Connect-JSON frame, aborts stream, and coalesces/caches hits', async () => {
  let reqCount = 0;
  let openStreams = 0;
  const server = http.createServer((req, res) => {
    reqCount++;
    openStreams++;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/connect+json' });
    const payload = Buffer.from(
      JSON.stringify({ cascadeId: '00000000-0000-4000-8000-000000000001', steps: [{ id: 'first-frame' }] }),
      'utf8',
    );
    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = 0;
    frame.writeUInt32BE(payload.length, 1);
    payload.copy(frame, 5);
    res.write(frame);
    req.on('close', () => {
      openStreams--;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const snapCache = createConvoSnapshotCache({
      getTargetInfo: async () => ({ port: port + 1, httpPort: port, csrfToken: 'snap-csrf' }),
    });
    const cid = '00000000-0000-4000-8000-000000000001';
    const [b1, b2] = await Promise.all([snapCache.getSnapshot(cid), snapCache.getSnapshot(cid)]);
    assert.equal(reqCount, 1);
    assert.equal(JSON.parse(b1.toString('utf8')).steps[0].id, 'first-frame');
    assert.equal(b1.toString('utf8'), b2.toString('utf8'));
    const b3 = await snapCache.getSnapshot(cid);
    assert.equal(reqCount, 1);
    assert.equal(b3.toString('utf8'), b1.toString('utf8'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openStreams, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SW_JS push pre-warms convo snapshot into IndexedDB and notificationclick posts AGY_OPEN_CASCADE before focus', async () => {
  const listeners = new Map();
  const storeMap = new Map();
  const idbData = new Map();
  const eventsOrder = [];
  const notifCalls = [];
  const postedMsgs = [];
  let fetchedConvoUrl = '';

  const reqWrap = (run) => {
    const req = { result: undefined, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => run(req));
    return req;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const tx = { oncomplete: null, onerror: null, onabort: null };
      const store = {
        get: (k) => reqWrap((req) => { req.result = idbData.get(k); req.onsuccess?.(); }),
        put: (v) => reqWrap((req) => { idbData.set(v.key, v); req.result = v.key; req.onsuccess?.(); }),
        delete: (k) => reqWrap((req) => { idbData.delete(k); req.onsuccess?.(); }),
        getAllKeys: () => reqWrap((req) => { req.result = Array.from(idbData.keys()); req.onsuccess?.(); }),
      };
      tx.objectStore = () => store;
      setTimeout(() => tx.oncomplete?.(), 2);
      return tx;
    },
  };

  const sandbox = {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    indexedDB: { open: () => reqWrap((req) => { req.result = db; req.onsuccess?.(); }) },
    caches: {
      keys: async () => ['agy-relay-static-v12'],
      open: async () => ({
        match: async (k) => storeMap.get(String(k)) || null,
        put: async (k, resp) => { storeMap.set(String(k), resp); },
      }),
    },
    fetch: async (input) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u.startsWith('/relay-cache/convo/')) {
        fetchedConvoUrl = u;
        return new Response(JSON.stringify({ cascadeId: '00000000-0000-4000-8000-000000000001', steps: [{ id: 'prewarmed' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('<html><script>window.__APP_CONFIG__={"csrfToken":"sw-csrf"};</script></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'x-agy-shell-hash': 'h1' },
      });
    },
    self: null,
  };

  const cid = '00000000-0000-4000-8000-000000000001';
  const client = {
    url: 'https://relay.example:8421/',
    focused: false,
    postMessage: (msg) => {
      eventsOrder.push('postMessage');
      postedMsgs.push(msg);
    },
    focus: async () => {
      await new Promise((r) => setTimeout(r, 25));
      eventsOrder.push('focusResolved');
    },
  };
  sandbox.self = {
    location: { origin: 'https://relay.example:8421' },
    registration: {
      showNotification: async (title, opts) => {
        notifCalls.push({ title, opts });
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => [client],
    },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
  };

  vm.runInNewContext(SW_JS, sandbox);

  let waitPromise = Promise.resolve();
  listeners.get('push')({
    data: { json: () => ({ title: 'Antigravity', body: 'Done', cascadeId: cid, url: `/c/${cid}`, force: true }) },
    waitUntil: (p) => { waitPromise = p; },
  });
  await waitPromise;
  assert.equal(notifCalls.length, 1);
  assert.equal(fetchedConvoUrl, `/relay-cache/convo/${cid}`);
  assert.equal(idbData.get(`convo:${cid}`)?.data?.steps?.[0]?.id, 'prewarmed');
  assert.ok(storeMap.has('/__agy_app_shell'));

  let clickWait = Promise.resolve();
  listeners.get('notificationclick')({
    notification: { close: () => {}, data: { cascadeId: cid, url: `/c/${cid}` } },
    waitUntil: (p) => { clickWait = p; },
  });
  await clickWait;
  assert.deepEqual(eventsOrder, ['postMessage', 'focusResolved']);
  assert.equal(postedMsgs[0].type, 'AGY_OPEN_CASCADE');
  assert.equal(postedMsgs[0].cascadeId, cid);
});

test('MOBILE_JS /c/<uuid> prioritizes StreamAgentStateUpdates, adopts convo prefetch, and recovers via AGY_OPEN_CASCADE', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms = 0, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const cid = '00000000-0000-4000-8000-000000000001';
  const idbData = new Map([
    [`convo:${cid}`, { key: `convo:${cid}`, data: { cascadeId: cid, steps: [{ id: 'old-idb' }] }, updatedAt: Date.now() }],
  ]);
  const reqWrap = (run) => {
    const req = { result: undefined, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => run(req));
    return req;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const tx = { oncomplete: null, onerror: null, onabort: null };
      const store = {
        get: (k) => reqWrap((req) => { req.result = idbData.get(k); req.onsuccess?.(); }),
        put: (v) => reqWrap((req) => { idbData.set(v.key, v); req.result = v.key; req.onsuccess?.(); }),
        delete: (k) => reqWrap((req) => { idbData.delete(k); req.onsuccess?.(); }),
        getAllKeys: () => reqWrap((req) => { req.result = Array.from(idbData.keys()); req.onsuccess?.(); }),
      };
      tx.objectStore = () => store;
      trackTimeout(() => tx.oncomplete?.(), 2);
      return tx;
    },
  };

  const sockets = [];
  class OrderedWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 2);
    }
    send(raw) {
      this.sent.push(raw);
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }

  let swMsgListener = null;
  const lsMap = new Map();
  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
      }
    },
    TextDecoder,
    TextEncoder,
    DecompressionStream: class {},
    WebSocket: OrderedWS,
    Response,
    indexedDB: { open: () => reqWrap((req) => { req.result = db; req.onsuccess?.(); }) },
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    setInterval: trackInterval,
    clearInterval: trackClearInterval,
    queueMicrotask,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    __APP_CONFIG__: { csrfToken: 'boot-csrf' },
    localStorage: {
      length: 0,
      key: () => null,
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        addEventListener: (type, fn) => { if (type === 'message') swMsgListener = fn; },
      },
    },
    document: {
      readyState: 'complete',
      head: { appendChild: () => {} },
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, append: () => {} }),
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: () => null,
      getElementsByTagName: () => [],
      visibilityState: 'visible',
    },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: `https://relay.example:8421/c/${cid}`,
      pathname: `/c/${cid}`,
      search: '',
    },
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => setTimeout(r, 15));

    const earlyRaw = sockets[0];
    const startTypes = earlyRaw.sent.map((s) => JSON.parse(s).procedure);
    const convoIdx = startTypes.indexOf('/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates');
    assert.ok(convoIdx >= 0, 'Expected boot convo prefetch');
    assert.equal(startTypes.indexOf('/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries'), -1);

    // Adopt in-flight convo prefetch without duplicate wire RPC
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const msgs = [];
    sock.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));
    const sentBefore = earlyRaw.sent.length;
    sock.send(JSON.stringify({
      streamId: 'real-c1',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      stream: true,
      payload: { conversationId: cid, initialStepsPageBounds: { startIndex: -50 } },
    }));
    assert.equal(earlyRaw.sent.length, sentBefore);
    // Let 0ms microtask deliver cached IDB pre-paint before live network frame arrives
    await Promise.resolve();

    // Prefetch frame arrives -> rewritten to real-c1 AND flushes deferred JetboxSubscribeToSummaries
    earlyRaw.onmessage(new MessageEvent('message', {
      data: JSON.stringify({ streamId: '__agy_pre_1', type: 'data', payload: { cascadeId: cid, steps: [{ id: 'live-1' }] } }),
    }));
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(msgs.some((m) => m.streamId === 'real-c1' && m.payload?.steps?.[0]?.id === 'old-idb'));
    assert.ok(msgs.some((m) => m.streamId === 'real-c1' && m.payload?.steps?.[0]?.id === 'live-1'));
    assert.ok(earlyRaw.sent.some((s) => s.includes('JetboxSubscribeToSummaries')));

    // Close active socket, simulate SW updating IDB while in background, then trigger AGY_OPEN_CASCADE
    sock.close();
    idbData.set(`convo:${cid}`, {
      key: `convo:${cid}`,
      data: { cascadeId: cid, steps: [{ id: 'fresh-from-sw' }] },
      updatedAt: Date.now() + 50,
    });
    const socketsBeforeNotif = sockets.length;
    swMsgListener?.({ data: { type: 'AGY_OPEN_CASCADE', cascadeId: cid, url: `/c/${cid}` } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sockets.length, socketsBeforeNotif + 1, 'Expected standby socket prewarmed even when active closed');

    const standbyWrap = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const standbyMsgs = [];
    standbyWrap.addEventListener('message', (ev) => standbyMsgs.push(JSON.parse(ev.data)));
    standbyWrap.send(JSON.stringify({
      streamId: 'real-c2',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      stream: true,
      payload: { conversationId: cid },
    }));
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      standbyMsgs.some((m) => m.streamId === 'real-c2' && m.payload?.steps?.[0]?.id === 'fresh-from-sw'),
      'Expected fresh SW IDB snapshot to override stale memory cache',
    );
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('injectMobileHead places inline mobile script early, mobile CSS after upstream inline styles, and sets fetchpriority', () => {
  const html =
    '<!doctype html><html><head><script>window.__APP_CONFIG__ = {"csrfToken":"abc"};</script>' +
    '<link rel="stylesheet" href="/jetbox.css" />' +
    '<style>html, body, #root { height: 100%; background-color: transparent; }</style>' +
    '</head><body><script defer src="/prism_bundle.js"></script><script src="/main.js"></script></body></html>';
  const patched = injectMobileHead(
    html,
    { '/jetbox.css': 'v1', '/main.js': 'v2', '/prism_bundle.js': 'v3' },
    { css: '#root{height:var(--agy-vvh,100dvh)}', js: 'console.log(1);' },
  );
  const cfgIdx = patched.indexOf('window.__APP_CONFIG__');
  const mobileJsIdx = patched.indexOf('<script data-agy-relay="mobile-js">');
  const cssLinkIdx = patched.indexOf('<link rel="stylesheet" href="/jetbox.css?v=v1"');
  const upstreamStyleIdx = patched.indexOf('background-color: transparent');
  const mobileCssIdx = patched.indexOf('<style data-agy-relay="mobile-css">');
  assert.ok(cfgIdx > 0 && mobileJsIdx > cfgIdx, 'mobile-js should appear after __APP_CONFIG__');
  assert.ok(cssLinkIdx > mobileJsIdx, 'mobile-js should appear before blocking jetbox.css stylesheet');
  assert.ok(mobileCssIdx > upstreamStyleIdx, 'mobile-css should appear after upstream inline <style> so #root/--agy-vvh overrides win');
  assert.ok(patched.includes('<link rel="preload" as="script" href="/main.js?v=v2" fetchpriority="high" />'));
  assert.ok(patched.includes('<script fetchpriority="high" src="/main.js?v=v2"></script>'));
  assert.ok(patched.includes('<script fetchpriority="low" defer src="/prism_bundle.js?v=v3"></script>'));
});

test('ws-deflate-bridge pooled deflateWsPayload and inflateWsPayload roundtrip concurrently across sizes', async () => {
  const smallA = Buffer.from(JSON.stringify({ msg: 'hello-small', seq: 1 }), 'utf8');
  const smallB = Buffer.from(JSON.stringify({ msg: 'hello-small-2', seq: 2 }), 'utf8');
  const largeA = Buffer.from(JSON.stringify({ big: 'x'.repeat(72 * 1024), list: Array.from({ length: 200 }, (_, i) => i) }), 'utf8');
  const largeB = Buffer.from(JSON.stringify({ big: 'y'.repeat(70 * 1024), tag: 'concurrent' }), 'utf8');

  const [c1, c2, c3, c4] = await Promise.all([
    deflateWsPayload(smallA, 3),
    deflateWsPayload(largeA, 4),
    deflateWsPayload(smallB, 3),
    deflateWsPayload(largeB, 4),
  ]);
  const [d1, d2, d3, d4] = await Promise.all([
    inflateWsPayload(c1),
    inflateWsPayload(c2),
    inflateWsPayload(c3),
    inflateWsPayload(c4),
  ]);
  assert.equal(d1.toString('utf8'), smallA.toString('utf8'));
  assert.equal(d2.toString('utf8'), largeA.toString('utf8'));
  assert.equal(d3.toString('utf8'), smallB.toString('utf8'));
  assert.equal(d4.toString('utf8'), largeB.toString('utf8'));
});

test('MOBILE_JS progressively chunks large summary snapshots without losing or clobbering updates', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms = 0, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const cid = '00000000-0000-4000-8000-000000000001';
  const bigUpdates = {};
  bigUpdates[cid] = { summary: 'boot-convo', lastModifiedTime: '2026-01-01T00:00:00Z' };
  bigUpdates['active-1'] = { summary: 'active-item', notFullyIdle: true, lastModifiedTime: '2026-01-02T00:00:00Z' };
  bigUpdates['sub-boot'] = { summary: 'child', trajectoryMetadata: { parentConversationId: cid }, lastModifiedTime: '2026-01-03T00:00:00Z' };
  for (let i = 0; i < 317; i++) {
    bigUpdates[`old-${i}`] = {
      summary: `sum-${i}`,
      lastModifiedTime: `2026-02-${String(1 + (i % 28)).padStart(2, '0')}T${String(Math.floor(i / 28)).padStart(2, '0')}:00:00Z`,
    };
  }

  let rawSockRef = null;
  class ChunkTestWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      rawSockRef = this;
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 2);
    }
    send(raw) {
      this.sent.push(raw);
      if (typeof raw === 'string' && raw.includes('"__agy_pre_sum"')) {
        this.onmessage?.(new MessageEvent('message', {
          data: JSON.stringify({ streamId: '__agy_pre_sum', type: 'data', payload: { updates: bigUpdates } }),
        }));
      }
    }
    close() {
      this.readyState = 3;
    }
  }

  const lsMap = new Map();
  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
      }
    },
    TextDecoder,
    TextEncoder,
    DecompressionStream: class {},
    WebSocket: ChunkTestWS,
    Response,
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    setInterval: trackInterval,
    clearInterval: trackClearInterval,
    queueMicrotask,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    __APP_CONFIG__: { csrfToken: 'boot-csrf' },
    localStorage: {
      length: 0,
      key: () => null,
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    navigator: {},
    document: {
      readyState: 'complete',
      head: { appendChild: () => {} },
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, append: () => {} }),
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: () => null,
      getElementsByTagName: () => [],
      visibilityState: 'visible',
    },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: `https://relay.example:8421/c/${cid}`,
      pathname: `/c/${cid}`,
      search: '',
    },
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => setTimeout(r, 15));
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const sumFrames = [];
    sock.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.streamId === 'real-sum' && m.type === 'data') sumFrames.push(m.payload);
    });
    sock.send(JSON.stringify({ streamId: 'real-sum', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries', stream: true, payload: {} }));

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sumFrames.length, 1);
    const firstKeys = Object.keys(sumFrames[0].updates || {});
    assert.ok(firstKeys.length <= 60, `Expected <= 60 immediate summaries, got ${firstKeys.length}`);
    assert.ok(sumFrames[0].updates[cid] && sumFrames[0].updates['active-1'] && sumFrames[0].updates['sub-boot']);

    // Send live update for a deferred key before chunked timer fires -> must not be clobbered!
    rawSockRef.onmessage(new MessageEvent('message', {
      data: JSON.stringify({ streamId: '__agy_pre_sum', type: 'data', payload: { updates: { 'old-0': { summary: 'live-updated-0' } } } }),
    }));

    await new Promise((r) => setTimeout(r, 160));
    assert.ok(sumFrames.length >= 3, `Expected >= 3 chunked frames, got ${sumFrames.length}`);
    const merged = Object.create(null);
    for (const frame of sumFrames) {
      Object.assign(merged, frame.updates || {});
    }
    assert.equal(Object.keys(merged).length, 320);
    assert.equal(merged['old-0'].summary, 'live-updated-0');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('web-push subscribe skips redundant disk writes for unchanged active subscription', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-push-noop-'));
  const manager = createWebPushManager({ configDir: tmpDir, getTargetInfo: async () => null });
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const sub = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/noop-test',
    keys: {
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: crypto.randomBytes(16).toString('base64url'),
    },
  };
  try {
    manager.subscribe({ subscription: sub, userAgent: 'Mozilla/5.0 Android Chrome' });
    const statePath = path.join(tmpDir, 'web-push.json');
    const t0 = new Date(Date.now() - 5000);
    fs.utimesSync(statePath, t0, t0);
    const beforeMtime = fs.statSync(statePath).mtimeMs;
    manager.subscribe({ subscription: sub, userAgent: 'Mozilla/5.0 Android Chrome' });
    const afterMtime = fs.statSync(statePath).mtimeMs;
    assert.equal(afterMtime, beforeMtime);
  } finally {
    manager.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SW_JS preserves versioned /main.js in persistent asset cache across SW upgrades', async () => {
  const listeners = new Map();
  const cachesBacking = new Map([
    ['agy-relay-static-v12', new Map([
      ['https://relay.example:8421/__agy_app_shell', new Response('<html>old-shell</html>', { status: 200 })],
      ['https://relay.example:8421/main.js?v=keep123', new Response('console.log("cached-main");', { status: 200 })],
    ])],
  ]);
  const deletedCaches = [];
  let fetchCalls = 0;

  const makeCacheApi = (map) => ({
    keys: async () => Array.from(map.keys()).map((u) => ({ url: u })),
    match: async (k) => {
      const key = typeof k === 'string' ? k : k?.url;
      if (map.has(key)) return map.get(key).clone();
      for (const [entryUrl, resp] of map.entries()) {
        try {
          const u = new URL(entryUrl);
          if (u.pathname + u.search === key) return resp.clone();
        } catch {}
      }
      return undefined;
    },
    put: async (k, resp) => {
      const key = typeof k === 'string' ? k : k?.url;
      map.set(key, resp);
    },
  });

  const sandbox = {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    caches: {
      keys: async () => Array.from(cachesBacking.keys()),
      delete: async (k) => {
        deletedCaches.push(k);
        return cachesBacking.delete(k);
      },
      open: async (name) => {
        if (!cachesBacking.has(name)) cachesBacking.set(name, new Map());
        return makeCacheApi(cachesBacking.get(name));
      },
    },
    fetch: async (req) => {
      fetchCalls++;
      const url = typeof req === 'string' ? req : req.url;
      if (url.endsWith('/')) {
        return new Response('<html><script>window.__APP_CONFIG__={"csrfToken":"c1"};</script></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-agy-shell-hash': 'shell-v13' },
        });
      }
      return new Response('network-main', { status: 200 });
    },
    self: null,
  };

  sandbox.self = {
    location: { origin: 'https://relay.example:8421' },
    clients: { claim: async () => {}, matchAll: async () => [] },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => listeners.set(type, fn),
  };

  vm.runInNewContext(SW_JS, sandbox);

  let waitP = Promise.resolve();
  listeners.get('activate')({ waitUntil: (p) => { waitP = p; } });
  await waitP;
  assert.ok(deletedCaches.includes('agy-relay-static-v12'));
  assert.ok(cachesBacking.get('agy-relay-assets-v1')?.has('https://relay.example:8421/main.js?v=keep123'));

  let fetchRespPromise = null;
  fetchCalls = 0;
  listeners.get('fetch')({
    request: { method: 'GET', mode: 'no-cors', url: 'https://relay.example:8421/main.js?v=keep123' },
    waitUntil: () => {},
    respondWith: (p) => { fetchRespPromise = p; },
  });
  const served = await fetchRespPromise;
  assert.equal(await served.text(), 'console.log("cached-main");');
  assert.equal(fetchCalls, 0);
});

test('MOBILE_JS AGY_OPEN_CASCADE pushes fresh IDB snapshot into same-convo open stream and wakes sleeping backoff timers', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms = 0, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const cid = '00000000-0000-4000-8000-000000000001';
  const idbData = new Map([
    [`convo:${cid}`, { key: `convo:${cid}`, data: { cascadeId: cid, steps: [{ id: 'initial-idb' }] }, updatedAt: Date.now() }],
  ]);
  const reqWrap = (run) => {
    const req = { result: undefined, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => run(req));
    return req;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    close: () => {},
    transaction: () => {
      const tx = { oncomplete: null, onerror: null, onabort: null };
      const store = {
        get: (k) => reqWrap((req) => { req.result = idbData.get(k); req.onsuccess?.(); }),
        put: (v) => reqWrap((req) => { idbData.set(v.key, v); req.result = v.key; req.onsuccess?.(); }),
        delete: (k) => reqWrap((req) => { idbData.delete(k); req.onsuccess?.(); }),
        getAllKeys: () => reqWrap((req) => { req.result = Array.from(idbData.keys()); req.onsuccess?.(); }),
      };
      tx.objectStore = () => store;
      trackTimeout(() => tx.oncomplete?.(), 2);
      return tx;
    },
  };

  const sockets = [];
  class MockWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
        this.dispatchEvent(new Event('open'));
      }, 2);
    }
    send(raw) {
      this.sent.push(raw);
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }

  let swMsgListener = null;
  const lsMap = new Map();
  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent: class CloseEvent extends Event {
      constructor(type, init = {}) {
        super(type);
        this.code = init.code ?? 1000;
      }
    },
    TextDecoder,
    TextEncoder,
    DecompressionStream: class {},
    WebSocket: MockWS,
    Response,
    indexedDB: { open: () => reqWrap((req) => { req.result = db; req.onsuccess?.(); }) },
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    setInterval: trackInterval,
    clearInterval: trackClearInterval,
    queueMicrotask,
    requestAnimationFrame: (fn) => trackTimeout(fn, 0),
    __APP_CONFIG__: { csrfToken: 'boot-csrf' },
    localStorage: {
      length: 0,
      key: () => null,
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
    },
    navigator: {
      serviceWorker: {
        register: async () => ({}),
        addEventListener: (type, fn) => { if (type === 'message') swMsgListener = fn; },
      },
    },
    document: {
      readyState: 'complete',
      head: { appendChild: () => {} },
      documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
      createElement: () => ({ setAttribute: () => {}, append: () => {} }),
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: () => null,
      getElementsByTagName: () => [],
      visibilityState: 'visible',
    },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: `https://relay.example:8421/c/${cid}`,
      pathname: `/c/${cid}`,
      search: '',
    },
    fetch: async () => new Response('{}', { status: 200 }),
    addEventListener: () => {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => setTimeout(r, 15));

    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const msgs = [];
    sock.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));
    sock.send(JSON.stringify({
      streamId: 'real-same',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      stream: true,
      payload: { conversationId: cid },
    }));

    // Complete frame 1 so activeStateStreams removes 'real-same', while openStateStreams retains it!
    sockets[0].onmessage(new MessageEvent('message', {
      data: JSON.stringify({ streamId: '__agy_pre_1', type: 'data', payload: { cascadeId: cid, steps: [{ id: 'step-before' }] } }),
    }));
    await new Promise((r) => setTimeout(r, 10));

    // SW writes updated snapshot while user is looking elsewhere, then user taps notification for SAME conversation
    idbData.set(`convo:${cid}`, {
      key: `convo:${cid}`,
      data: { cascadeId: cid, steps: [{ id: 'finished-reply' }] },
      updatedAt: Date.now() + 100,
    });
    swMsgListener?.({ data: { type: 'AGY_OPEN_CASCADE', cascadeId: cid, url: `/c/${cid}` } });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(
      msgs.some((m) => m.streamId === 'real-same' && m.payload?.steps?.[0]?.id === 'finished-reply'),
      'Expected fresh IDB snapshot pushed immediately into already-open same-convo stream',
    );

    // Close active socket -> external 8000ms backoff timer is tracked and woken immediately by AGY_OPEN_CASCADE
    sock.close();
    let backoffWoke = false;
    sandbox.setTimeout(() => { backoffWoke = true; }, 8000);
    swMsgListener?.({ data: { type: 'AGY_OPEN_CASCADE', cascadeId: cid, url: `/c/${cid}` } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(backoffWoke, true);
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('SW_JS notificationclick openWindow finishes without waiting for prewarm and push passes AbortSignal to shell revalidation', async () => {
  const listeners = new Map();
  const opened = [];
  const fetchCalls = [];
  const cid = '22222222-2222-4222-8222-222222222222';
  const cacheObj = {
    match: async () => null,
    put: async () => {},
  };
  const sandbox = {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    caches: { open: async () => cacheObj, keys: async () => [], delete: async () => true },
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), hasSignal: Boolean(init?.signal) });
      if (String(url) === '/') {
        return new Response('<html><head><script>window.__APP_CONFIG__={"csrfToken":"t1"};</script></head></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-agy-shell-hash': 'h1' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
    self: {
      location: { origin: 'https://relay.example:8421' },
      registration: { showNotification: async () => {} },
      clients: {
        claim: async () => {},
        matchAll: async () => [],
        openWindow: async (u) => { opened.push(u); },
      },
      skipWaiting: async () => {},
      addEventListener: (t, fn) => listeners.set(t, fn),
    },
  };
  vm.runInNewContext(SW_JS, sandbox);

  let pushWait = Promise.resolve();
  listeners.get('push')({
    data: { json: () => ({ title: 'A', body: 'B', cascadeId: cid, url: `/c/${cid}`, force: true }) },
    waitUntil: (p) => { pushWait = p; },
  });
  await pushWait;
  const rootFetch = fetchCalls.find((c) => c.url === '/');
  assert.ok(rootFetch && rootFetch.hasSignal, 'push shell revalidation must pass AbortSignal so SW never hangs');

  fetchCalls.length = 0;
  let clickWait = Promise.resolve();
  listeners.get('notificationclick')({
    notification: { close: () => {}, data: { cascadeId: cid, url: `/c/${cid}` } },
    waitUntil: (p) => { clickWait = p; },
  });
  await clickWait;
  assert.deepEqual(opened, [`https://relay.example:8421/c/${cid}`]);
  assert.equal(fetchCalls.length, 0, 'notificationclick openWindow must not block on extra prewarm fetches');
});

test('MOBILE_JS waits for slow connecting standby socket and hot-swaps on open instead of closing active socket', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  try {
    const nativeSockets = [];
    class MockWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        nativeSockets.push(this);
        // First socket opens immediately; standby socket opens slowly at 720ms (> 600ms probe timeout)
        const delay = nativeSockets.length === 1 ? 5 : 720;
        trackTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.(new Event('open'));
        }, delay);
      }
      send(d) { this.sent.push(d); }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
      }
    }

    const docListeners = new Map();
    const realDateNow = Date.now;
    let nowOffset = 0;
    const MockDate = class extends Date {
      static now() { return realDateNow() + nowOffset; }
    };
    const cid = '33333333-3333-4333-8333-333333333333';
    const sandbox = {
      Date: MockDate,
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      WebSocket: MockWS,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      setInterval: trackInterval,
      clearInterval: trackClearInterval,
      queueMicrotask,
      console,
      fetch: async () => new Response('{"ok":true}', { status: 200 }),
      __APP_CONFIG__: { csrfToken: 'csrf-slow' },
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: `https://relay.example:8421/c/${cid}`, pathname: `/c/${cid}`, search: '', assign() {}, reload() {} },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        body: null,
        addEventListener: (t, fn) => docListeners.set(t, fn),
        getElementById: () => null,
        createElement: () => ({ setAttribute() {}, append() {} }),
      },
      navigator: { userAgent: 'Mozilla/5.0 Android Chrome' },
      localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => setTimeout(r, 25));

    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    await new Promise((r) => setTimeout(r, 10));
    sock.send(JSON.stringify({
      streamId: 'real-slow',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      stream: true,
      payload: { conversationId: cid },
    }));

    let closedCount = 0;
    sock.addEventListener('close', () => closedCount++);

    const vis = docListeners.get('visibilitychange');
    sandbox.document.visibilityState = 'hidden';
    vis();
    nowOffset += 10_000;
    sandbox.document.visibilityState = 'visible';
    vis();

    // At 640ms (> 600ms probe timeout, < 720ms standby open): active socket must NOT be killed prematurely!
    await new Promise((r) => setTimeout(r, 640));
    assert.equal(closedCount, 0);
    assert.equal(sock.readyState, 1);

    // At 770ms (after standby opens at 720ms): standby hot-swaps seamlessly and replays real-slow!
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(closedCount, 0);
    assert.equal(sock.readyState, 1);
    assert.equal(nativeSockets.length, 2);
    assert.ok(nativeSockets[1].sent.some((s) => s.includes('"streamId":"real-slow"')));
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_JS nativeNotifications.send skips duplicate local notification when Web Push is subscribed', async () => {
  const shown = [];
  let activeSub = { endpoint: 'https://fcm.googleapis.com/fcm/send/test' };
  const swReg = {
    pushManager: { getSubscription: async () => activeSub },
    showNotification: async (title, opts) => { shown.push({ title, opts }); },
  };
  const sandbox = {
    URL,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent,
    Response,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    console,
    Notification: { permission: 'granted' },
    location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: 'https://relay.example:8421/', pathname: '/', search: '', assign() {}, reload() {} },
    document: {
      readyState: 'loading',
      visibilityState: 'hidden',
      hasFocus: () => false,
      addEventListener() {},
    },
    navigator: {
      serviceWorker: { ready: Promise.resolve(swReg), register: async () => swReg, addEventListener() {} },
    },
    localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  vm.runInNewContext(MOBILE_JS, sandbox);
  await sandbox.nativeNotifications.send({ title: 'Antigravity', body: 'Done', payload: { cascadeId: 'cid-1' } });
  assert.equal(shown.length, 0, 'must suppress duplicate local notification when Web Push is active');

  activeSub = null;
  await sandbox.nativeNotifications.send({ title: 'Antigravity', body: 'Done', payload: { cascadeId: 'cid-1' } });
  assert.equal(shown.length, 1, 'should still deliver local notification when Web Push is not subscribed');
});

test('pruneStaleDiskCache removes expired old-version files while keeping active and recent files', async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agy-cache-prune-'));
  try {
    const activeKey = getDiskCacheKey('/main.js', 'W/"v2352"');
    const staleKey = getDiskCacheKey('/main.js', 'W/"v2300"');
    const recentKey = getDiskCacheKey('/jetbox.css', 'W/"v2351"');
    const activeFile = path.join(dir, `${activeKey}.br`);
    const staleFile = path.join(dir, `${staleKey}.br`);
    const recentFile = path.join(dir, `${recentKey}.gz`);
    const unrelatedFile = path.join(dir, 'notes.txt');

    await Promise.all([
      fs.promises.writeFile(activeFile, 'active'),
      fs.promises.writeFile(staleFile, 'stale'),
      fs.promises.writeFile(recentFile, 'recent'),
      fs.promises.writeFile(unrelatedFile, 'keep'),
    ]);
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    await fs.promises.utimes(activeFile, oldTime, oldTime);
    await fs.promises.utimes(staleFile, oldTime, oldTime);

    const removed = await pruneStaleDiskCache([activeKey], { cacheDir: dir, maxAgeMs: 5 * 60 * 1000 });
    assert.equal(removed, 1);
    const remaining = (await fs.promises.readdir(dir)).sort();
    assert.deepEqual(remaining, [path.basename(activeFile), path.basename(recentFile), 'notes.txt'].sort());
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});

test('MOBILE_JS prefetches and adopts 2.35.2 blocking boot unary RPCs (GetLocalUserInfo, GetServerConfiguration, GetMendelFlags)', async () => {
  const nativeSockets = [];
  const timers = new Set();
  const intervals = new Set();
  const origSetTimeout = setTimeout;
  const origSetInterval = setInterval;

  class FakeNativeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      nativeSockets.push(this);
      const t = origSetTimeout(() => {
        this.readyState = 1;
        const ev = new Event('open');
        this.onopen?.(ev);
        this.dispatchEvent(ev);
      }, 5);
      timers.add(t);
    }
    emitMessage(payload) {
      const ev = new MessageEvent('message', { data: JSON.stringify(payload) });
      this.onmessage?.(ev);
      this.dispatchEvent(ev);
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      this.readyState = 3;
      const ev = new CloseEvent('close', { code: 1000 });
      this.onclose?.(ev);
      this.dispatchEvent(ev);
    }
  }

  try {
    const sandbox = {
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      setTimeout: (fn, ms, ...args) => {
        const id = origSetTimeout(fn, ms, ...args);
        timers.add(id);
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
        return clearTimeout(id);
      },
      setInterval: (fn, ms, ...args) => {
        const id = origSetInterval(fn, ms, ...args);
        intervals.add(id);
        return id;
      },
      clearInterval: (id) => {
        intervals.delete(id);
        return clearInterval(id);
      },
      queueMicrotask,
      Date,
      WebSocket: FakeNativeWebSocket,
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: 'https://relay.example:8421/', pathname: '/', search: '' },
      __APP_CONFIG__: { csrfToken: 'csrf-2352' },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: {} },
        head: { appendChild() {} },
        body: null,
        createElement: () => ({ setAttribute() {}, style: {} }),
        getElementById: () => null,
        addEventListener() {},
      },
      navigator: {},
      localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
      addEventListener() {},
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => origSetTimeout(r, 20));

    assert.equal(nativeSockets.length, 1);
    const early = nativeSockets[0];
    assert.ok(early.sent.some((s) => s.includes('__agy_pre_local_user') && s.includes('/GetLocalUserInfo')));
    assert.ok(early.sent.some((s) => s.includes('__agy_pre_srv_cfg') && s.includes('/GetServerConfiguration')));
    assert.ok(early.sent.some((s) => s.includes('__agy_pre_mendel') && s.includes('/GetMendelFlags')));

    // LocalUserInfo finishes BEFORE app calls it -> RAM instant reply (0 extra wire send)
    early.emitMessage({ streamId: '__agy_pre_local_user', type: 'data', payload: { username: 'u1', homeDirUri: 'file:///home/u1' } });
    early.emitMessage({ streamId: '__agy_pre_local_user', type: 'end', statusCode: 200 });

    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const received = [];
    sock.addEventListener('message', (ev) => received.push(JSON.parse(ev.data)));
    await new Promise((r) => origSetTimeout(r, 10));

    const sentBefore = early.sent.length;
    sock.send(JSON.stringify({ streamId: 'app-local-1', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/GetLocalUserInfo', stream: false, payload: {} }));
    // MendelFlags is still in-flight -> adopted without sending a duplicate request
    sock.send(JSON.stringify({ streamId: 'app-mendel-1', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/GetMendelFlags', stream: false, payload: {} }));
    assert.equal(early.sent.length, sentBefore, 'neither RAM-hit nor in-flight-adopted boot RPC should re-send over wire');

    // Now MendelFlags prefetch completes -> forwarded under app-mendel-1
    early.emitMessage({ streamId: '__agy_pre_mendel', type: 'data', payload: { experimentConfig: { experiments: [] } } });
    early.emitMessage({ streamId: '__agy_pre_mendel', type: 'end', statusCode: 200 });

    await new Promise((r) => origSetTimeout(r, 10));
    assert.ok(received.some((m) => m.streamId === 'app-local-1' && m.type === 'data' && m.payload.username === 'u1'));
    assert.ok(received.some((m) => m.streamId === 'app-mendel-1' && m.type === 'data' && Array.isArray(m.payload.experimentConfig.experiments)));

    // Subsequent poll of GetMendelFlags goes live over wire (not stuck on boot cache)
    sock.send(JSON.stringify({ streamId: 'app-mendel-2', type: 'start', procedure: '/exa.language_server_pb.LanguageServerService/GetMendelFlags', stream: false, payload: {} }));
    assert.equal(early.sent.length, sentBefore + 1);
    assert.ok(early.sent[early.sent.length - 1].includes('"streamId":"app-mendel-2"'));
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_JS rewrites RequestAgentStatePageUpdate subscriberId to adopted prefetch subscriberId for older messages', async () => {
  const nativeSockets = [];
  const timers = new Set();
  const intervals = new Set();
  const origSetTimeout = setTimeout;
  const origSetInterval = setInterval;

  class FakeNativeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      nativeSockets.push(this);
      const t = origSetTimeout(() => {
        this.readyState = 1;
        const ev = new Event('open');
        this.onopen?.(ev);
        this.dispatchEvent(ev);
      }, 5);
      timers.add(t);
    }
    send(data) {
      this.sent.push(String(data));
    }
    close() {
      this.readyState = 3;
      const ev = new CloseEvent('close', { code: 1000 });
      this.onclose?.(ev);
      this.dispatchEvent(ev);
    }
  }

  try {
    const cid = '11111111-2222-4333-8444-555555555555';
    const sandbox = {
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      setTimeout: (fn, ms, ...args) => {
        const id = origSetTimeout(fn, ms, ...args);
        timers.add(id);
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
        return clearTimeout(id);
      },
      setInterval: (fn, ms, ...args) => {
        const id = origSetInterval(fn, ms, ...args);
        intervals.add(id);
        return id;
      },
      clearInterval: (id) => {
        intervals.delete(id);
        return clearInterval(id);
      },
      queueMicrotask,
      Date,
      WebSocket: FakeNativeWebSocket,
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: `https://relay.example:8421/c/${cid}`, pathname: `/c/${cid}`, search: '' },
      __APP_CONFIG__: { csrfToken: 'csrf-2352' },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: {} },
        head: { appendChild() {} },
        body: null,
        createElement: () => ({ setAttribute() {}, style: {} }),
        getElementById: () => null,
        addEventListener() {},
      },
      navigator: {},
      localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
      addEventListener() {},
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => origSetTimeout(r, 20));

    const early = nativeSockets[0];
    const preFrame = early.sent.map((s) => JSON.parse(s)).find((m) => m.procedure?.includes('StreamAgentStateUpdates'));
    assert.ok(preFrame && preFrame.streamId.startsWith('__agy_pre_'));

    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    await new Promise((r) => origSetTimeout(r, 10));

    // App subscribes with its own subscriberId; relay adopts the prefetched stream
    sock.send(JSON.stringify({
      streamId: 'app-stream-1',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      stream: true,
      payload: {
        conversationId: cid,
        subscriberId: 'app-sub-uuid',
        initialStepsPageBounds: { startIndex: -50 },
      },
    }));

    // App requests older messages using its own subscriberId -> must be rewritten to preFrame.streamId
    sock.send(JSON.stringify({
      streamId: 'app-page-1',
      type: 'start',
      procedure: '/exa.language_server_pb.LanguageServerService/RequestAgentStatePageUpdate',
      stream: false,
      payload: {
        conversationId: cid,
        subscriberId: 'app-sub-uuid',
        stepPageBounds: { startIndex: -200 },
      },
    }));

    const pageFrame = early.sent.map((s) => JSON.parse(s)).find((m) => m.streamId === 'app-page-1');
    assert.ok(pageFrame, 'RequestAgentStatePageUpdate should be sent over wire');
    assert.equal(pageFrame.payload.subscriberId, preFrame.streamId, 'subscriberId must be rewritten to adopted prefetch subscriberId');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_JS WebTransport blackhole watchdog closes silent WT socket and persists cooldown for TCP fallback', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const scaled = ms >= 1000 ? Math.max(10, Math.round(ms / 50)) : ms;
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, scaled);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  try {
    let wtConstructed = 0;
    const nativeSockets = [];

    class SilentBlackholeWebTransport {
      constructor() {
        wtConstructed++;
        this.ready = Promise.resolve();
        this.closed = new Promise(() => {});
      }
      async createBidirectionalStream() {
        return {
          writable: { getWriter: () => ({ write: async () => {}, close: async () => {} }) },
          readable: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) },
        };
      }
      close() {}
    }

    class MockWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        nativeSockets.push(this);
        trackTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.(new Event('open'));
        }, 5);
      }
      send(d) { this.sent.push(d); }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
      }
    }

    const lsStore = new Map();
    const sandbox = {
      Date,
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      DecompressionStream: globalThis.DecompressionStream,
      WebTransport: SilentBlackholeWebTransport,
      WebSocket: MockWS,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      setInterval: trackInterval,
      clearInterval: trackClearInterval,
      queueMicrotask,
      console,
      fetch: async () => new Response('{}', { status: 200 }),
      __APP_CONFIG__: { csrfToken: 'csrf-wt-bh' },
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: 'https://relay.example:8421/', pathname: '/', search: '', assign() {}, reload() {} },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        body: null,
        addEventListener() {},
        getElementById: () => null,
        createElement: () => ({ setAttribute() {}, append() {} }),
      },
      navigator: { userAgent: 'Mozilla/5.0 Android Chrome' },
      localStorage: {
        get length() { return lsStore.size; },
        getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
        setItem: (k, v) => lsStore.set(k, String(v)),
        removeItem: (k) => lsStore.delete(k),
        key: (i) => Array.from(lsStore.keys())[i] ?? null,
      },
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    let closeReason = '';
    sock.addEventListener('open', () => {
      sock.send(JSON.stringify({
        streamId: 'app-boot-1',
        type: 'start',
        procedure: '/exa.language_server_pb.LanguageServerService/GetUserStatus',
        stream: false,
        payload: {},
      }));
    });
    sock.addEventListener('close', (ev) => { closeReason = ev.reason || ''; });

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(wtConstructed, 1);
    assert.equal(sock.readyState, 3, 'silent WT socket must be closed by blackhole watchdog');
    assert.equal(closeReason, 'wt-blackhole-timeout');
    assert.equal(sandbox.__agyWtDisabled, true);
    assert.ok(Array.from(lsStore.values()).some((v) => Number(v) > Date.now()), 'WT cooldown must be persisted');

    // Reconnect after WT blackhole must skip WebTransport and go straight to NativeWebSocket (TCP)
    const sock2 = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(wtConstructed, 1, 'must not retry WebTransport while cooldown is active');
    assert.equal(sock2.readyState, 1);
    assert.equal(sandbox.__agyActiveTransport, 'websocket-tcp');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('Antigravity 2.36.0: /symbols-icons static cache helpers, SW caching, boot RPCs, and push banner offset', async () => {
  const { isCacheableStaticPath, isLongLivedStaticPath } = await import('./lib/constants.mjs');

  assert.equal(isCacheableStaticPath('/main.js'), true);
  assert.equal(isCacheableStaticPath('/symbols-icons/icons/files/yaml.svg'), true);
  assert.equal(isCacheableStaticPath('/symbols-icons/icons/files/python.svg'), true);
  assert.equal(isCacheableStaticPath('/symbols-icons/../secret.svg'), false);
  assert.equal(isCacheableStaticPath('/symbols-icons/icons/files/readme.html'), false);
  assert.equal(isCacheableStaticPath('/c/eee9a10b-8da1-4af8-94b3-c7b31d93551a'), false);
  assert.equal(isLongLivedStaticPath('/symbols-icons/icons/files/yaml.svg'), true);
  assert.equal(isLongLivedStaticPath('/main.js'), false);

  // SW intercepts /symbols-icons/*.svg, caches image/svg+xml, and ignores text/html SPA fallbacks
  const cacheStores = new Map();
  const openCache = async (name) => {
    let map = cacheStores.get(name);
    if (!map) {
      map = new Map();
      cacheStores.set(name, map);
    }
    return {
      match: async (k) => map.get(typeof k === 'string' ? k : k?.url) || undefined,
      put: async (k, v) => { map.set(typeof k === 'string' ? k : k?.url, v); },
      delete: async (k) => {
        if (typeof k === 'string') return map.delete(k);
        if (k?.url) {
          const parsed = new URL(k.url, 'https://relay.example:8421');
          return map.delete(parsed.pathname + parsed.search) || map.delete(k.url);
        }
        return false;
      },
      keys: async () => Array.from(map.keys()).map((u) => ({ url: new URL(u, 'https://relay.example:8421').toString() })),
    };
  };
  const listeners = new Map();
  const swSandbox = {
    self: null,
    location: { origin: 'https://relay.example:8421' },
    URL,
    Headers,
    Response,
    AbortController,
    caches: {
      open: openCache,
      keys: async () => Array.from(cacheStores.keys()),
      delete: async (k) => cacheStores.delete(k),
    },
    fetch: async (url) => {
      if (String(url).includes('missing.svg')) {
        return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml', etag: '"svg-1"' } });
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    setTimeout,
    clearTimeout,
  };
  swSandbox.self = swSandbox;
  vm.runInNewContext(SW_JS, swSandbox);
  const onFetch = listeners.get('fetch');

  let svgRespPromise = null;
  onFetch({
    request: { method: 'GET', mode: 'cors', url: 'https://relay.example:8421/symbols-icons/icons/files/yaml.svg' },
    respondWith: (p) => { svgRespPromise = p; },
    waitUntil: () => {},
  });
  assert.ok(svgRespPromise, 'SW must intercept /symbols-icons/*.svg');
  const svgResp = await svgRespPromise;
  assert.equal(svgResp.status, 200);
  const shellStore = cacheStores.get('agy-relay-shell-v17');
  assert.ok(shellStore?.has('/symbols-icons/icons/files/yaml.svg'), 'valid SVG icon must be cached in SW');

  let htmlRespPromise = null;
  onFetch({
    request: { method: 'GET', mode: 'cors', url: 'https://relay.example:8421/symbols-icons/icons/files/missing.svg' },
    respondWith: (p) => { htmlRespPromise = p; },
    waitUntil: () => {},
  });
  await htmlRespPromise;
  assert.equal(shellStore?.has('/symbols-icons/icons/files/missing.svg'), false, 'HTML fallback must not be cached as SVG');

  // MOBILE_JS prefetches 2.36.0 boot RPCs and no longer prefetches obsolete GetWorkspaceInfos
  assert.ok(MOBILE_JS.includes('/exa.language_server_pb.LanguageServerService/ListProjects'));
  assert.ok(MOBILE_JS.includes('/exa.language_server_pb.LanguageServerService/HasAuthToken'));
  assert.ok(MOBILE_JS.includes('/exa.language_server_pb.LanguageServerService/GetAuthStatus'));
  assert.ok(MOBILE_JS.includes('/exa.language_server_pb.LanguageServerService/FetchAdminControls'));
  assert.equal(MOBILE_JS.includes('/GetWorkspaceInfos'), false);

  // Push banner sits below mobile header bar
  assert.match(MOBILE_CSS, /#agy-relay-push-banner\s*\{[^}]*top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*48px\)/);
});

test('Antigravity 2.39.0: caches worker/page bundles, guards text/html fallback, and handles ?v=dev', async () => {
  const { isCacheableStaticPath, isLongLivedStaticPath } = await import('./lib/constants.mjs');

  for (const p of [
    '/workers/shiki_worker.js',
    '/diff_worker.js',
    '/page_agent_bundle.js',
    '/page_facade_bundle.js',
  ]) {
    assert.equal(isCacheableStaticPath(p), true, `${p} should be cacheable`);
    assert.equal(isLongLivedStaticPath(p), false, `${p} should not be marked long-lived`);
  }

  const cacheStores = new Map();
  const openCache = async (name) => {
    let map = cacheStores.get(name);
    if (!map) {
      map = new Map();
      cacheStores.set(name, map);
    }
    return {
      match: async (k) => map.get(typeof k === 'string' ? k : k?.url) || undefined,
      put: async (k, v) => { map.set(typeof k === 'string' ? k : k?.url, v); },
      delete: async (k) => {
        if (typeof k === 'string') return map.delete(k);
        if (k?.url) {
          const parsed = new URL(k.url, 'https://relay.example:8421');
          return map.delete(parsed.pathname + parsed.search) || map.delete(k.url);
        }
        return false;
      },
      keys: async () => Array.from(map.keys()).map((u) => ({ url: new URL(u, 'https://relay.example:8421').toString() })),
    };
  };
  await openCache('agy-relay-assets-v1').then((c) =>
    c.put('/workers/shiki_worker.js?v=2.38.0', new Response('old', { status: 200 })),
  );

  const listeners = new Map();
  const pendingWaitUntil = [];
  const networkHits = [];
  const swSandbox = {
    self: null,
    location: { origin: 'https://relay.example:8421' },
    URL,
    Headers,
    Response,
    AbortController,
    caches: {
      open: openCache,
      keys: async () => Array.from(cacheStores.keys()),
      delete: async (k) => cacheStores.delete(k),
    },
    fetch: async (reqOrUrl) => {
      const u = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl?.url;
      networkHits.push(u);
      if (String(u).includes('page_agent_bundle.js')) {
        return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('console.log("worker");', {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', etag: '"w-239"' },
      });
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    setTimeout,
    clearTimeout,
  };
  swSandbox.self = swSandbox;
  vm.runInNewContext(SW_JS, swSandbox);
  const onFetch = listeners.get('fetch');

  const dispatchFetch = async (url) => {
    let respPromise = null;
    onFetch({
      request: { method: 'GET', mode: 'cors', url },
      respondWith: (p) => { respPromise = p; },
      waitUntil: (p) => { pendingWaitUntil.push(Promise.resolve(p).catch(() => {})); },
    });
    assert.ok(respPromise, `SW must intercept ${url}`);
    return respPromise;
  };

  // 1. Versioned worker bundle caches in ASSET_CACHE_NAME and prunes older version
  const firstShiki = await dispatchFetch('https://relay.example:8421/workers/shiki_worker.js?v=2.39.0');
  assert.equal(firstShiki.status, 200);
  await Promise.all(pendingWaitUntil.splice(0));
  const assetStore = cacheStores.get('agy-relay-assets-v1');
  assert.ok(assetStore?.has('/workers/shiki_worker.js?v=2.39.0'));
  assert.equal(assetStore?.has('/workers/shiki_worker.js?v=2.38.0'), false);

  // 2. Subsequent hit is served from assetStore without network call
  const hitsBeforeSecond = networkHits.length;
  const secondShiki = await dispatchFetch('https://relay.example:8421/workers/shiki_worker.js?v=2.39.0');
  assert.equal(secondShiki.status, 200);
  assert.equal(networkHits.length, hitsBeforeSecond);

  // 3. Versioned asset returning text/html SPA fallback must NOT be cached
  const htmlFallback = await dispatchFetch('https://relay.example:8421/page_agent_bundle.js?v=2.39.0');
  assert.equal(htmlFallback.status, 200);
  await Promise.all(pendingWaitUntil.splice(0));
  assert.equal(assetStore?.has('/page_agent_bundle.js?v=2.39.0'), false);

  // 4. ?v=dev routes through ETag revalidation shell cache rather than ASSET_CACHE_NAME
  const devResp = await dispatchFetch('https://relay.example:8421/diff_worker.js?v=dev');
  assert.equal(devResp.status, 200);
  await Promise.all(pendingWaitUntil.splice(0));
  assert.equal(assetStore?.has('/diff_worker.js?v=dev'), false);
  const shellStore = cacheStores.get('agy-relay-shell-v17');
  assert.ok(shellStore?.has('/diff_worker.js'));

  // 5. injectMobileHead preserves 2.39.0 anti-flash colorScheme script and places mobile CSS after upstream inline styles
  const html239 =
    '<!doctype html><html lang="en"><head>' +
    '<script>window.__APP_CONFIG__ = {"productName":"antigravity","csrfToken":"","appVersion":"2.39.0"};</script>' +
    '<style>html,body,#root{height:100%;background-color:transparent;}</style>' +
    '<script>(() => { document.documentElement.style.colorScheme = "dark"; })();</script>' +
    '</head><body><div id="root"></div><script defer src="/prism_bundle.js"></script><script src="/main.js"></script></body></html>';
  const patched = injectMobileHead(
    html239,
    { '/main.js': 'm1', '/prism_bundle.js': 'p1' },
    { css: '#root{height:100dvh;}', js: MOBILE_JS },
  );
  assert.ok(patched.includes('document.documentElement.style.colorScheme = "dark";'));
  const upstreamStyleIdx = patched.indexOf('background-color:transparent');
  const mobileCssIdx = patched.indexOf('data-agy-relay="mobile-css"');
  assert.ok(upstreamStyleIdx !== -1 && mobileCssIdx > upstreamStyleIdx);
});

test('MOBILE_JS prevents ghost queued messages across cached snapshots, late replays, notification IDB pushes, and hot-swap', async () => {
  const timers = new Set();
  const intervals = new Set();
  const origSetTimeout = setTimeout;
  const origSetInterval = setInterval;
  let nowOffset = 0;
  const FakeDate = class extends Date {
    static now() {
      return Date.now() + nowOffset;
    }
  };
  const trackTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = origSetInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  const cid = '99999999-2222-4333-8444-555555555555';
  const idbData = new Map([
    [
      `convo:${cid}`,
      {
        key: `convo:${cid}`,
        data: {
          cascadeId: cid,
          steps: [{ id: 's-old', text: 'queued word inside step text' }],
          queuedMessages: [{ id: 'q-stale', text: 'already sent message' }],
          update: { mainTrajectoryUpdate: { steps: [{ id: 's-old' }] }, queuedUserInputs: [{ text: 'already sent' }] },
        },
        updatedAt: Date.now() - 5000,
      },
    ],
  ]);
  const makeReq = (fn) => {
    const req = { result: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      req.result = fn();
      req.onsuccess?.();
    });
    return req;
  };
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction: () => {
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: () => ({
          get: (k) => makeReq(() => idbData.get(k)),
          put: (rec) => {
            idbData.set(rec.key, rec);
            queueMicrotask(() => tx.oncomplete?.());
          },
          delete: (k) => {
            idbData.delete(k);
            queueMicrotask(() => tx.oncomplete?.());
          },
          getAllKeys: () => makeReq(() => Array.from(idbData.keys())),
        }),
      };
      return tx;
    },
  };
  const fakeIndexedDB = {
    open: () => {
      const req = { result: fakeDb, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  const sockets = [];
  class FakeWS extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      trackTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.(new Event('open'));
      }, 5);
    }
    send(d) {
      this.sent.push(String(d));
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.(new CloseEvent('close', { code, reason, wasClean: true }));
    }
  }

  const docListeners = new Map();
  let swMsgListener = null;
  const sandbox = {
    URL,
    Date: FakeDate,
    Event,
    EventTarget,
    MessageEvent,
    CloseEvent,
    Response,
    TextEncoder,
    TextDecoder,
    indexedDB: fakeIndexedDB,
    setTimeout: trackTimeout,
    clearTimeout: trackClearTimeout,
    setInterval: trackInterval,
    clearInterval: trackClearInterval,
    queueMicrotask,
    WebSocket: FakeWS,
    fetch: async () => new Response('{}', { status: 200 }),
    __APP_CONFIG__: { csrfToken: 'csrf-q-test' },
    location: {
      protocol: 'https:',
      host: 'relay.example:8421',
      origin: 'https://relay.example:8421',
      href: `https://relay.example:8421/c/${cid}`,
      pathname: `/c/${cid}`,
      search: '',
      assign() {},
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      head: { appendChild() {} },
      body: null,
      createElement: () => ({ setAttribute() {}, style: {}, append() {} }),
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: (t, fn) => docListeners.set(t, fn),
    },
    navigator: {
      serviceWorker: {
        register: () => Promise.resolve(),
        addEventListener: (t, fn) => {
          if (t === 'message') swMsgListener = fn;
        },
      },
    },
    localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  try {
    vm.runInNewContext(MOBILE_JS, sandbox);
    await new Promise((r) => origSetTimeout(r, 20));

    const earlyRaw = sockets[0];
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    const msgs = [];
    sock.addEventListener('message', (ev) => msgs.push(JSON.parse(ev.data)));

    // 1. Boot cached replay strips queuedMessages & nested queuedUserInputs while keeping steps intact
    sock.send(
      JSON.stringify({
        streamId: 's-1',
        type: 'start',
        procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
        stream: true,
        payload: { conversationId: cid, initialStepsPageBounds: { startIndex: -50 } },
      }),
    );
    await Promise.resolve();
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].payload.steps[0].id, 's-old');
    assert.equal(msgs[0].payload.queuedMessages, undefined, 'top-level queuedMessages must be stripped from cached replay');
    assert.equal(
      msgs[0].payload.update?.queuedUserInputs,
      undefined,
      'nested queuedUserInputs must be stripped from cached replay',
    );

    // 2. Live Frame 1 arrives WITH a live queued message -> delivered intact to app, stripped in cache
    earlyRaw.onmessage(
      new MessageEvent('message', {
        data: JSON.stringify({
          streamId: '__agy_pre_1',
          type: 'data',
          payload: {
            cascadeId: cid,
            steps: [{ id: 's-live-1' }],
            queuedMessages: [{ id: 'q-live', text: 'currently queued' }],
          },
        }),
      }),
    );
    await new Promise((r) => origSetTimeout(r, 10));
    const liveMsg1 = msgs.find((m) => m.payload?.steps?.[0]?.id === 's-live-1');
    assert.ok(liveMsg1, 'live frame must be delivered');
    assert.equal(liveMsg1.payload.queuedMessages.length, 1, 'live frame queuedMessages must not be mutated');

    // 3. Stale IDB notification push (updatedAt older than lastLiveAt) must be ignored
    const countBeforeOldNotif = msgs.length;
    idbData.set(`convo:${cid}`, {
      key: `convo:${cid}`,
      data: { cascadeId: cid, steps: [{ id: 's-ancient' }], queuedMessages: [{ id: 'q-ancient' }] },
      updatedAt: FakeDate.now() - 10_000,
    });
    swMsgListener?.({ data: { type: 'AGY_OPEN_CASCADE', cascadeId: cid, url: `/c/${cid}` } });
    await new Promise((r) => origSetTimeout(r, 15));
    assert.equal(
      msgs.slice(countBeforeOldNotif).some((m) => m.payload?.steps?.[0]?.id === 's-ancient'),
      false,
      'stale IDB snapshot older than lastLiveAt must not overwrite open stream',
    );

    // 4. Live Frame 2 arrives (message dequeued) -> invalidates cached snapshot so re-subscribe won't replay stale Frame 1
    earlyRaw.onmessage(
      new MessageEvent('message', {
        data: JSON.stringify({
          streamId: '__agy_pre_1',
          type: 'data',
          payload: { cascadeId: cid, steps: [{ id: 's-live-1' }, { id: 's-sent' }] },
        }),
      }),
    );
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(idbData.has(`convo:${cid}`), false, 'Frame 2 mutation must invalidate stale IDB snapshot');

    // 5. Because stream had queued activity, stale socket probe must NOT silently hot-swap on same streamId;
    //    it must close the stale socket and wake backoff timers so the app reconnects cleanly on standby!
    let closedCount = 0;
    sock.addEventListener('close', () => closedCount++);
    let backoffWoke = false;
    const visHandler = docListeners.get('visibilitychange');
    sandbox.document.visibilityState = 'hidden';
    visHandler();
    nowOffset += 10_000;
    sandbox.document.visibilityState = 'visible';
    visHandler();
    // Register a backoff timer once sock closes
    sock.addEventListener('close', () => {
      sandbox.setTimeout(() => {
        backoffWoke = true;
      }, 1000);
    });
    await new Promise((r) => origSetTimeout(r, 660));
    assert.equal(closedCount, 1, 'stream with queued activity must close stale socket instead of silent hot-swap');
    await new Promise((r) => origSetTimeout(r, 15));
    assert.equal(backoffWoke, true, 'backoff timer must be woken immediately when standby socket is ready');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_JS suppresses synthetic __agy_probe_ replies and enforces fallback WS connect timeout', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const scaled = ms >= 2000 ? Math.max(25, Math.round(ms / 100)) : ms;
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, scaled);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  try {
    let hangNextWs = false;
    const nativeSockets = [];
    class MockWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        nativeSockets.push(this);
        if (!hangNextWs) {
          trackTimeout(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.onopen?.(new Event('open'));
          }, 5);
        }
      }
      send(d) { this.sent.push(d); }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
      }
    }

    const sandbox = {
      Date,
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      WebSocket: MockWS,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      setInterval: trackInterval,
      clearInterval: trackClearInterval,
      queueMicrotask,
      console,
      fetch: async () => new Response('{}', { status: 200 }),
      __APP_CONFIG__: { csrfToken: 'csrf-probe' },
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: 'https://relay.example:8421/', pathname: '/', search: '', assign() {}, reload() {} },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        body: null,
        addEventListener() {},
        getElementById: () => null,
        createElement: () => ({ setAttribute() {}, append() {} }),
      },
      navigator: { userAgent: 'Mozilla/5.0 Android Chrome' },
      localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    const sock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    await new Promise((r) => setTimeout(r, 20));
    const appMessages = [];
    sock.onmessage = (ev) => appMessages.push(ev.data);

    // Synthetic probe reply must be swallowed and NOT delivered to app onmessage
    nativeSockets[0].onmessage(
      new MessageEvent('message', { data: JSON.stringify({ streamId: '__agy_probe_1', type: 'pong' }) }),
    );
    nativeSockets[0].onmessage(
      new MessageEvent('message', { data: JSON.stringify({ streamId: 'real-9', type: 'data', payload: { ok: true } }) }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appMessages.length, 1);
    assert.ok(appMessages[0].includes('"streamId":"real-9"'));

    // Next WS hangs in CONNECTING: fallback connect timeout must close it with 'ws-connect-timeout'
    hangNextWs = true;
    const hungSock = new sandbox.WebSocket('wss://relay.example:8421/connect-websocket');
    let closeReason = '';
    hungSock.addEventListener('close', (ev) => { closeReason = ev.reason || ''; });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(hungSock.readyState, 3);
    assert.equal(closeReason, 'ws-connect-timeout');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('MOBILE_JS health retry continues past 5 failures, wakes control backoff on recovery, and listens to navigator.connection', async () => {
  const timers = new Set();
  const intervals = new Set();
  const trackTimeout = (fn, ms = 0, ...args) => {
    const scaled = ms >= 1000 ? Math.max(8, Math.round(ms / 500)) : Math.min(ms, 20);
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, scaled);
    timers.add(id);
    return id;
  };
  const trackClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const trackInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervals.add(id);
    return id;
  };
  const trackClearInterval = (id) => {
    intervals.delete(id);
    clearInterval(id);
  };

  try {
    let healthCalls = 0;
    const winListeners = new Map();
    const connListeners = new Map();
    const nativeSockets = [];

    class MockWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        nativeSockets.push(this);
        trackTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.(new Event('open'));
        }, 5);
      }
      send(d) { this.sent.push(d); }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }));
      }
    }

    const sandbox = {
      Date,
      URL,
      Event,
      EventTarget,
      MessageEvent,
      CloseEvent,
      Response,
      TextEncoder,
      TextDecoder,
      WebSocket: MockWS,
      setTimeout: trackTimeout,
      clearTimeout: trackClearTimeout,
      setInterval: trackInterval,
      clearInterval: trackClearInterval,
      queueMicrotask,
      console,
      fetch: async (url) => {
        if (String(url).includes('/relay-health')) {
          healthCalls++;
          // Fail 7 times (> old 5-retry cap), then succeed on 8th call
          if (healthCalls < 8) return new Response('down', { status: 503 });
          return new Response('{"ok":true}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
      __APP_CONFIG__: { csrfToken: 'csrf-net' },
      location: { protocol: 'https:', host: 'relay.example:8421', origin: 'https://relay.example:8421', href: 'https://relay.example:8421/', pathname: '/', search: '', assign() {}, reload() {} },
      document: {
        readyState: 'complete',
        visibilityState: 'visible',
        documentElement: { style: { setProperty() {}, removeProperty() {} } },
        head: { appendChild() {} },
        body: null,
        addEventListener() {},
        getElementById: () => null,
        createElement: () => ({ setAttribute() {}, append() {} }),
      },
      navigator: {
        userAgent: 'Mozilla/5.0 Android Chrome',
        connection: { addEventListener: (t, fn) => connListeners.set(t, fn) },
      },
      localStorage: { length: 0, getItem: () => null, setItem() {}, removeItem() {}, key: () => null },
      addEventListener: (t, fn) => winListeners.set(t, fn),
      matchMedia: () => ({ matches: false }),
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;

    vm.runInNewContext(MOBILE_JS, sandbox);
    assert.equal(typeof connListeners.get('change'), 'function', 'must attach navigator.connection change listener');

    // Trigger online event -> starts health retry loop; must keep retrying past 5 failures until 8th succeeds
    winListeners.get('online')();
    await new Promise((r) => setTimeout(r, 320));
    assert.ok(healthCalls >= 8, `expected >= 8 health retries to recover, got ${healthCalls}`);

    // Trigger network change -> should run another health check after debounce
    const beforeChange = healthCalls;
    connListeners.get('change')();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(healthCalls > beforeChange, 'navigator.connection change must trigger health check');
  } finally {
    for (const id of timers) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
  }
});

test('attachWebSocketBridge aborts hung upstream 101 handshake after handshakeTimeoutMs', async () => {
  const { EventEmitter } = await import('node:events');
  const { attachWebSocketBridge } = await import('./ws-deflate-bridge.mjs');

  const clientSocket = new EventEmitter();
  clientSocket.destroyed = false;
  clientSocket.pause = () => {};
  clientSocket.resume = () => {};
  clientSocket.setNoDelay = () => {};

  const upstreamSocket = new EventEmitter();
  upstreamSocket.destroyed = false;
  upstreamSocket.setNoDelay = () => {};
  upstreamSocket.write = () => true;

  let cleanedUp = 0;
  attachWebSocketBridge({
    req: { headers: { 'sec-websocket-extensions': 'permessage-deflate' } },
    clientSocket,
    upstreamSocket,
    head: Buffer.alloc(0),
    rawRequestHeaders: 'GET /connect-websocket HTTP/1.1\r\n\r\n',
    handshakeTimeoutMs: 40,
    onCleanup: () => { cleanedUp++; },
  });

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(cleanedUp, 1, 'hung WS handshake must invoke onCleanup after timeout');
});

test('Antigravity 2.42.0: buildH2UpstreamHeaders supports http/h2c scheme and injectMobileHead deduplicates ?v= preloads', () => {
  const h2cHeaders = buildH2UpstreamHeaders(
    {
      method: 'POST',
      url: '/exa.language_server_pb.LanguageServerService/StartCascade',
      headers: {
        origin: 'https://100.64.210.2:8421',
        referer: 'https://100.64.210.2:8421/c/abc',
      },
    },
    34897,
    { forceIdentity: false, stripConditional: false, proto: 'http' },
  );
  assert.equal(h2cHeaders[':scheme'], 'http');
  assert.equal(h2cHeaders[':authority'], '127.0.0.1:34897');
  assert.equal(h2cHeaders.origin, 'http://127.0.0.1:34897');
  assert.equal(h2cHeaders.referer, 'http://127.0.0.1:34897/c/abc');

  const html242 =
    '<!doctype html><html><head>' +
    '<script>window.__APP_CONFIG__ = {"productName":"antigravity","csrfToken":"","appVersion":"2.42.0"};</script>' +
    '<link rel="stylesheet" href="/jetbox.css?v=4374f81b" />' +
    '<link rel="stylesheet" href="/compiled_tailwind.css?v=54483aac" />' +
    '</head><body><div id="root"></div>' +
    '<script defer src="/prism_bundle.js?v=87de4f69"></script>' +
    '<script src="/main.js?v=99440909"></script>' +
    '</body></html>';

  // Cold start without relay assetVersions: preload preserves upstream ?v= hashes so browser never double-fetches.
  const cold = injectMobileHead(html242, {}, { css: '#root{}', js: '' });
  assert.ok(cold.includes('href="/jetbox.css?v=4374f81b"'));
  assert.ok(cold.includes('href="/compiled_tailwind.css?v=54483aac"'));
  assert.ok(cold.includes('as="script" href="/main.js?v=99440909"'));

  // Warm cache with relay assetVersions: replaces upstream ?v= cleanly so preload and script/link match.
  const warm = injectMobileHead(
    html242,
    { '/main.js': 'etagmain', '/jetbox.css': 'etagjb', '/compiled_tailwind.css': 'etagtw', '/prism_bundle.js': 'etagpr' },
    { css: '#root{}', js: '' },
  );
  assert.ok(warm.includes('as="script" href="/main.js?v=etagmain"'));
  assert.ok(warm.includes('src="/main.js?v=etagmain"'));
  assert.ok(!warm.includes('?v=99440909'));
  assert.ok(warm.includes('href="/jetbox.css?v=etagjb"'));
  assert.ok(!warm.includes('?v=4374f81b'));
  assert.ok(warm.includes('src="/prism_bundle.js?v=etagpr"'));
});

test('initMobileFileSheet long-pressing + button triggers direct image upload and suppresses trailing click', async () => {
  const fs = await import('node:fs');
  const fileSheetSrc = fs.readFileSync(new URL('./client/file-sheet.js', import.meta.url), 'utf8');

  const docListeners = new Map();
  const makeClassList = () => {
    const s = new Set();
    return {
      add: (c) => s.add(c),
      remove: (c) => s.delete(c),
      contains: (c) => s.has(c),
    };
  };

  let origClicks = 0;
  const origClickRecord = [];
  const fileInput = {
    tagName: 'INPUT',
    type: 'file',
    attrs: new Map(),
    listeners: new Map(),
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (arr) this.listeners.set(type, arr.filter((f) => f !== fn));
    },
    dispatch(type) {
      const arr = [...(this.listeners.get(type) || [])];
      for (const fn of arr) fn({ type });
    },
  };

  function HTMLInputElement() {}
  HTMLInputElement.prototype.click = function () {
    origClicks++;
    origClickRecord.push({
      accept: this.getAttribute?.('accept') ?? null,
      capture: this.getAttribute?.('capture') ?? null,
    });
  };
  function HTMLElement() {}
  HTMLElement.prototype.focus = function () {};

  const makeButton = ({ label = '', text = '', hasPlusSvg = false, inComposer = true } = {}) => {
    const btn = {
      tagName: 'BUTTON',
      disabled: false,
      textContent: text,
      classList: makeClassList(),
      getAttribute(k) {
        if (k === 'aria-label') return label;
        return null;
      },
      closest(sel) {
        if (sel === 'button, [role="button"]') return btn;
        return null;
      },
      contains(target) { return target === btn; },
      querySelectorAll(sel) {
        if (sel === 'svg' && hasPlusSvg) {
          return [{
            getAttribute(k) { return k === 'class' ? 'lucide lucide-plus' : null; },
            querySelectorAll() { return []; },
          }];
        }
        return [];
      },
      parentElement: inComposer ? composer : null,
    };
    return btn;
  };

  const composer = {
    tagName: 'DIV',
    parentElement: null,
    querySelector(sel) {
      if (sel.includes('textarea')) return { tagName: 'TEXTAREA' };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'input[type="file"]') return [fileInput];
      return [];
    },
  };

  const body = { tagName: 'BODY', appendChild() {} };
  const doc = {
    body,
    activeElement: null,
    documentElement: { tagName: 'HTML' },
    getElementById() { return null; },
    querySelectorAll(sel) { return sel === 'input[type="file"]' ? [fileInput] : []; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const win = {
    top: null,
    matchMedia: () => ({ matches: true }),
    addEventListener() {},
    removeEventListener() {},
  };
  win.top = win;

  const sandbox = {
    window: win,
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0', vibrate() {} },
    HTMLInputElement,
    HTMLElement,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    requestAnimationFrame: (fn) => fn(),
  };
  vm.runInNewContext(`${fileSheetSrc}\ninitMobileFileSheet();`, sandbox);

  const emitDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };

  // 1. Excluded button ("New conversation") should NOT trigger image upload
  const newChatBtn = makeButton({ label: 'New conversation', hasPlusSvg: true, inComposer: false });
  emitDoc('pointerdown', { target: newChatBtn, pointerType: 'touch', pointerId: 1, clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(origClicks, 0, 'New conversation button must not trigger image upload');

  // 2. Quick tap (< 260ms) on + button should NOT trigger image upload
  const plusBtn = makeButton({ label: 'Add context', hasPlusSvg: true });
  emitDoc('pointerdown', { target: plusBtn, pointerType: 'touch', pointerId: 2, clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 120));
  emitDoc('pointerup', { type: 'pointerup', target: plusBtn, pointerId: 2 });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(origClicks, 0, 'Short tap must not trigger image upload');

  // 3. Long press cancelled by movement > 10px
  emitDoc('pointerdown', { target: plusBtn, pointerType: 'touch', pointerId: 3, clientX: 10, clientY: 10 });
  emitDoc('pointermove', { target: plusBtn, pointerId: 3, clientX: 30, clientY: 10 });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(origClicks, 0, 'Moved touch must cancel long press');

  // 4. Long press on labeled + button triggers native input with accept="image/*" on release and suppresses trailing click
  emitDoc('pointerdown', { target: plusBtn, pointerType: 'touch', pointerId: 4, clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(origClicks, 0, 'Long press should wait for pointerup user activation before opening picker');
  emitDoc('pointerup', { type: 'pointerup', target: plusBtn, pointerId: 4 });
  assert.equal(origClicks, 1, 'Long press release should call origInputClick once');
  assert.deepEqual(origClickRecord[0], { accept: 'image/*', capture: null });

  let prevented = false;
  let stopped = false;
  emitDoc('click', {
    target: plusBtn,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
    stopImmediatePropagation() {},
  });
  assert.equal(prevented, true, 'Trailing click after long press must be prevented');
  assert.equal(stopped, true, 'Trailing click after long press must stop propagation');

  // After change event, original accept attribute should be restored (removed here since it was absent)
  fileInput.dispatch('change');
  assert.equal(fileInput.getAttribute('accept'), null, 'accept attribute must be restored after change');

  // 5. Unlabeled SVG plus button inside composer also triggers image upload on release
  const unlabeledPlusBtn = makeButton({ label: '', text: '', hasPlusSvg: true, inComposer: true });
  emitDoc('pointerdown', { target: unlabeledPlusBtn, pointerType: 'touch', pointerId: 5, clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 320));
  emitDoc('pointerup', { type: 'pointerup', target: unlabeledPlusBtn, pointerId: 5 });
  assert.equal(origClicks, 2, 'Unlabeled composer plus button should trigger image upload on long press release');
  assert.deepEqual(origClickRecord[1], { accept: 'image/*', capture: null });
  fileInput.dispatch('cancel');

  // 6. Antigravity 2.42.0 exact button ([data-testid="chat-composer-attach"]) skips folder input (webkitdirectory property)
  const folderInput = {
    tagName: 'INPUT',
    type: 'file',
    webkitdirectory: true,
    hasAttribute: () => false,
    getAttribute: (k) => (k === 'data-testid' ? 'chat-composer-folder-input' : null),
  };
  composer.querySelectorAll = (sel) => (sel === 'input[type="file"]' ? [folderInput, fileInput] : []);
  const exactBtn = makeButton({ label: '添加上下文', hasPlusSvg: false, inComposer: true });
  exactBtn.closest = (sel) => (sel.includes('chat-composer-attach') ? exactBtn : null);
  emitDoc('pointerdown', { target: exactBtn, pointerType: 'touch', pointerId: 6, clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 320));
  emitDoc('pointerup', { type: 'pointerup', target: exactBtn, pointerId: 6 });
  assert.equal(origClicks, 3, 'Exact chat-composer-attach button should trigger image upload on long press release');
  assert.deepEqual(origClickRecord[2], { accept: 'image/*', capture: null });
  fileInput.dispatch('change');
});







