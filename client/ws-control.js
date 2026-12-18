  // Bypass same-origin no-cors priming fetch before WebSocket dial
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      if (init && init.mode === 'no-cors') {
        try {
          const rawUrl = typeof input === 'string' ? input : input?.url;
          if (rawUrl) {
            const u = new URL(rawUrl, location.href);
            if (u.origin === location.origin && u.pathname === '/connect-websocket') {
              return Promise.resolve(new Response(null, { status: 200 }));
            }
          }
        } catch {}
      }
      return origFetch(input, init);
    };
  }

  // Overlap /connect-websocket (WebTransport over HTTP/3 QUIC + wss:// fallback) with /main.js download & parse
  let triggerSocketProbe = null;
  let triggerConvoPrefetch = null;
  let prewarmStandbyControlSocket = null;
  let prepareNotificationCascade = null;
  let wakeControlBackoff = null;
  if (
    window === window.top &&
    typeof window.WebSocket === 'function' &&
    (location.protocol === 'https:' || location.protocol === 'http:')
  ) {
    const NativeWebSocket = window.WebSocket;
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeClearTimeout = window.clearTimeout.bind(window);
    const earlyWsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/connect-websocket';
    const wtUrl = 'https://' + location.host + '/wt-websocket';
    const canUseWT =
      location.protocol === 'https:' &&
      typeof window.WebTransport === 'function' &&
      typeof window.DecompressionStream === 'function' &&
      !/[?&]no-wt=1(?:&|$)/.test(location.search);

    const WT_FAIL_KEY = 'agy_relay_wt_fail_until';
    if (/[?&]wt=1(?:&|$)/.test(location.search)) {
      try { localStorage.removeItem(WT_FAIL_KEY); } catch {}
    } else {
      try {
        if (Number(localStorage.getItem(WT_FAIL_KEY) || 0) > Date.now()) {
          window.__agyWtDisabled = true;
        }
      } catch {}
    }

    const CONVO_UUID_RE = /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:$|[/?#])/i;
    const bootMatch = CONVO_UUID_RE.exec(location.pathname || '');
    const bootCascadeId = bootMatch ? bootMatch[1] : '';
    agyIdbCache.preloadBootKeys(bootCascadeId);

    const CONVO_CACHE_MAX = 12;
    const CONVO_CACHE_TTL_MS = 10 * 60 * 1000;
    const convoSnapshotCache = new Map();
    const activeStateStreams = new Map();
    const openStateStreams = new Map();
    const openControlStreams = new Map();
    const prefetchStreams = new Map();
    let preSeq = 0;
    const BOOT_UNARY_SPECS = [
      {
        match: '/GetUserStatus',
        procedure: '/exa.language_server_pb.LanguageServerService/GetUserStatus',
        preId: '__agy_pre_user',
        idbKey: 'boot:userStatus',
      },
      {
        match: '/GetLocalUserInfo',
        procedure: '/exa.language_server_pb.LanguageServerService/GetLocalUserInfo',
        preId: '__agy_pre_local_user',
        idbKey: 'boot:localUserInfo',
      },
      {
        match: '/GetServerConfiguration',
        procedure: '/exa.language_server_pb.LanguageServerService/GetServerConfiguration',
        preId: '__agy_pre_srv_cfg',
        idbKey: 'boot:serverConfig',
      },
      {
        match: '/GetMendelFlags',
        procedure: '/exa.language_server_pb.LanguageServerService/GetMendelFlags',
        preId: '__agy_pre_mendel',
        idbKey: 'boot:mendelFlags',
      },
      {
        match: '/GetCascadeNuxes',
        procedure: '/exa.language_server_pb.LanguageServerService/GetCascadeNuxes',
        preId: '__agy_pre_nuxes',
        idbKey: 'boot:cascadeNuxes',
      },
      {
        match: '/ListProjects',
        procedure: '/exa.language_server_pb.LanguageServerService/ListProjects',
        preId: '__agy_pre_projects',
        idbKey: 'boot:listProjects',
      },
      {
        match: '/HasAuthToken',
        procedure: '/exa.language_server_pb.LanguageServerService/HasAuthToken',
        preId: '__agy_pre_has_auth',
        idbKey: 'boot:hasAuthToken',
      },
      {
        match: '/GetAuthStatus',
        procedure: '/exa.language_server_pb.LanguageServerService/GetAuthStatus',
        preId: '__agy_pre_auth_status',
        idbKey: 'boot:authStatus',
      },
      {
        match: '/FetchAdminControls',
        procedure: '/exa.language_server_pb.LanguageServerService/FetchAdminControls',
        preId: '__agy_pre_admin_ctrls',
        idbKey: 'boot:adminControls',
      },
    ];
    const bootUnaryStates = new Map();
    for (const spec of BOOT_UNARY_SPECS) {
      bootUnaryStates.set(spec.preId, {
        spec,
        payload: null,
        at: 0,
        sock: null,
        inFlight: false,
        adoptedId: null,
        servedBoot: false,
      });
    }
    let bootSumState = null;
    const streamAliases = new Map();
    const reverseAliases = new Map();
    const subscriberAliases = new Map();

    const textDecoder = new TextDecoder();
    const textEncoder = new TextEncoder();

    const WebTransportWebSocket = createWebTransportWebSocketClass({ NativeWebSocket, WT_FAIL_KEY, textDecoder, textEncoder });

    let activeControlSocket = null;
    let standbySocket = null;
    let standbyTimer = 0;
    let lastInboundAt = 0;
    let lastSocketCloseAt = 0;
    let probeTimer = 0;
    let probeGraceTimer = 0;
    let probePendingSock = null;
    let probeTimedOut = false;
    let probeSeq = 0;

    const BACKOFF_DELAYS = new Set([1000, 2000, 4000, 8000, 16000, 30000]);
    const trackedBackoffTimers = new Map();

    const wakeBackoffTimers = () => {
      if (trackedBackoffTimers.size === 0) return;
      const snapshot = [...trackedBackoffTimers.entries()];
      trackedBackoffTimers.clear();
      for (const [id, entry] of snapshot) {
        try { nativeClearTimeout(id); } catch {}
        queueMicrotask(() => {
          try { entry.fn(...entry.args); } catch {}
        });
      }
    };
    wakeControlBackoff = wakeBackoffTimers;

    window.setTimeout = function(fn, delay, ...args) {
      const ms = Number(delay);
      const trackable =
        typeof fn === 'function' &&
        fn.length === 0 &&
        BACKOFF_DELAYS.has(ms) &&
        (!activeControlSocket || activeControlSocket.readyState !== 1);
      if (!trackable) {
        return nativeSetTimeout(fn, delay, ...args);
      }
      let timerId = 0;
      const wrapped = (...cbArgs) => {
        trackedBackoffTimers.delete(timerId);
        return fn(...cbArgs);
      };
      timerId = nativeSetTimeout(wrapped, delay, ...args);
      trackedBackoffTimers.set(timerId, { fn, args });
      return timerId;
    };

    window.clearTimeout = function(id) {
      trackedBackoffTimers.delete(id);
      return nativeClearTimeout(id);
    };

    const clearStandby = (closeUnused = false) => {
      if (standbyTimer) {
        nativeClearTimeout(standbyTimer);
        standbyTimer = 0;
      }
      if (closeUnused && standbySocket && !standbySocket._claimed) {
        const stale = standbySocket;
        standbySocket = null;
        try { stale.close(); } catch {}
      }
    };

    const QUEUED_FIELD_RE = /queue/i;
    const READ_ONLY_RPC_RE =
      /\/(?:StreamAgentStateUpdates|RequestAgentStatePageUpdate|JetboxSubscribeToSummaries|Get|List|Fetch|Has|Check|Search|Query)/;

    const snapshotHasQueuedData = (val, depth = 0) => {
      if (!val || typeof val !== 'object' || Array.isArray(val) || depth > 4) return false;
      const keys = Object.keys(val);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = val[k];
        if (QUEUED_FIELD_RE.test(k)) {
          if (Array.isArray(v)) {
            if (v.length > 0) return true;
          } else if (v && typeof v === 'object') {
            if (Object.keys(v).length > 0) return true;
          } else if (typeof v === 'number') {
            if (v > 0) return true;
          } else if (v) {
            return true;
          }
        } else if (v && typeof v === 'object' && !Array.isArray(v) && k !== 'steps' && k !== 'metadata') {
          if (snapshotHasQueuedData(v, depth + 1)) return true;
        }
      }
      return false;
    };

    const sanitizeConvoSnapshot = (val, depth = 0) => {
      if (!val || typeof val !== 'object' || Array.isArray(val) || depth > 4) return val;
      const keys = Object.keys(val);
      let out = null;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const v = val[k];
        if (QUEUED_FIELD_RE.test(k)) {
          if (!out) {
            out = {};
            for (let j = 0; j < i; j++) out[keys[j]] = val[keys[j]];
          }
          continue;
        }
        let nextV = v;
        if (v && typeof v === 'object' && !Array.isArray(v) && k !== 'steps' && k !== 'metadata') {
          nextV = sanitizeConvoSnapshot(v, depth + 1);
        }
        if (nextV !== v && !out) {
          out = {};
          for (let j = 0; j < i; j++) out[keys[j]] = val[keys[j]];
        }
        if (out) out[k] = nextV;
      }
      return out || val;
    };

    const invalidateConvoCache = (cascadeId) => {
      if (!cascadeId) return;
      convoSnapshotCache.delete(cascadeId);
      agyIdbCache.delete('convo:' + cascadeId);
    };

    const noteLiveStateFrame = (streamId, payload) => {
      const openEntry = streamId ? openStateStreams.get(streamId) : null;
      if (!openEntry) return null;
      openEntry.frameCount = (openEntry.frameCount || 0) + 1;
      openEntry.lastLiveAt = Date.now();
      if (!openEntry.hasQueuedActivity && payload && snapshotHasQueuedData(payload)) {
        openEntry.hasQueuedActivity = true;
      }
      if (openEntry.frameCount > 1 && openEntry.cacheValid) {
        openEntry.cacheValid = false;
        invalidateConvoCache(openEntry.cascadeId);
      }
      return openEntry;
    };

    const cacheConvoSnapshot = (cascadeId, payload) => {
      if (!cascadeId || !payload) return;
      const clean = sanitizeConvoSnapshot(payload);
      if (convoSnapshotCache.has(cascadeId)) convoSnapshotCache.delete(cascadeId);
      else if (convoSnapshotCache.size >= CONVO_CACHE_MAX) {
        const oldestKey = convoSnapshotCache.keys().next().value;
        if (oldestKey !== undefined) convoSnapshotCache.delete(oldestKey);
      }
      convoSnapshotCache.set(cascadeId, { payload: clean, at: Date.now() });
      agyIdbCache.putDebounced('convo:' + cascadeId, clean, 250);
    };

    const cancelPrefetchEntry = (sock, preId) => {
      const info = prefetchStreams.get(preId);
      if (!info) return;
      if (info.timer) nativeClearTimeout(info.timer);
      prefetchStreams.delete(preId);
      if (sock && sock.readyState === 1) {
        try { sock._rawSend(JSON.stringify({ streamId: preId, type: 'cancel' })); } catch {}
      }
    };

    let deferredSumTimer = 0;
    let deferredSumSock = null;

    const sendSummariesPrefetch = (sock) => {
      if (!sock || sock.readyState !== 1 || bootSumState) return;
      const csrf = window.__APP_CONFIG__?.csrfToken || '';
      if (!csrf) return;
      const preId = '__agy_pre_sum';
      const timer = nativeSetTimeout(() => {
        if (bootSumState && bootSumState.sock === sock && !bootSumState.adoptedId) {
          bootSumState = null;
          if (sock.readyState === 1) {
            try { sock._rawSend(JSON.stringify({ streamId: preId, type: 'cancel' })); } catch {}
          }
        }
      }, 15000);
      bootSumState = {
        preId,
        sock,
        adoptedId: null,
        mergedUpdates: Object.create(null),
        mergedDeletes: new Set(),
        extraPayloads: [],
        hasData: false,
        ended: false,
        timer,
        persistUpdates: Object.create(null),
        persistFrames: 0,
      };
      try {
        sock._rawSend(JSON.stringify({
          streamId: preId,
          type: 'start',
          procedure: '/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries',
          stream: true,
          headers: {
            'x-codeium-csrf-token': [csrf],
            'content-type': ['application/connect+json'],
            'connect-protocol-version': ['1'],
          },
          payload: {},
        }));
      } catch {
        nativeClearTimeout(timer);
        bootSumState = null;
      }
    };

    const flushDeferredSummaries = () => {
      if (deferredSumTimer) {
        nativeClearTimeout(deferredSumTimer);
        deferredSumTimer = 0;
      }
      const targetSock = deferredSumSock;
      deferredSumSock = null;
      if (targetSock && targetSock.readyState === 1) {
        sendSummariesPrefetch(targetSock);
      }
    };

    const clearPrefetchAndAliasTracking = (sock) => {
      if (deferredSumSock === sock) {
        if (deferredSumTimer) {
          nativeClearTimeout(deferredSumTimer);
          deferredSumTimer = 0;
        }
        deferredSumSock = null;
      }
      for (const [sid, entry] of activeStateStreams.entries()) {
        if (entry.sock === sock) activeStateStreams.delete(sid);
      }
      for (const [pid, info] of prefetchStreams.entries()) {
        if (info.sock === sock) {
          if (info.timer) nativeClearTimeout(info.timer);
          if (info.adoptedId) reverseAliases.delete(info.adoptedId);
          if (info.appSubscriberId) subscriberAliases.delete(info.appSubscriberId);
          streamAliases.delete(pid);
          prefetchStreams.delete(pid);
        }
      }
      for (const state of bootUnaryStates.values()) {
        if (state.sock === sock) {
          if (state.adoptedId) reverseAliases.delete(state.adoptedId);
          streamAliases.delete(state.spec.preId);
          state.sock = null;
          state.inFlight = false;
          state.adoptedId = null;
        }
      }
      if (bootSumState && bootSumState.sock === sock) {
        if (bootSumState.timer) nativeClearTimeout(bootSumState.timer);
        if (bootSumState.deferredTimer) nativeClearTimeout(bootSumState.deferredTimer);
        if (bootSumState.adoptedId) reverseAliases.delete(bootSumState.adoptedId);
        streamAliases.delete('__agy_pre_sum');
        bootSumState = null;
      }
    };

    const clearSocketTracking = (sock) => {
      clearPrefetchAndAliasTracking(sock);
      for (const [sid, entry] of openStateStreams.entries()) {
        if (entry.sock === sock) openStateStreams.delete(sid);
      }
      for (const [sid, entry] of openControlStreams.entries()) {
        if (entry.sock === sock) openControlStreams.delete(sid);
      }
    };

    const startBootPrefetches = (sock, bootOpts = {}) => {
      if (!sock || sock.readyState !== 1) return;
      const csrf = window.__APP_CONFIG__?.csrfToken || '';
      if (!csrf) return;
      for (const state of bootUnaryStates.values()) {
        if (state.payload || state.inFlight) continue;
        state.sock = sock;
        state.inFlight = true;
        try {
          sock._rawSend(JSON.stringify({
            streamId: state.spec.preId,
            type: 'start',
            procedure: state.spec.procedure,
            stream: false,
            headers: {
              'x-codeium-csrf-token': [csrf],
              'content-type': ['application/json'],
            },
            payload: {},
          }));
        } catch {
          state.sock = null;
          state.inFlight = false;
        }
      }
      if (!bootSumState) {
        const deferMs = Number(bootOpts.deferSummariesMs || 0);
        if (deferMs > 0) {
          if (deferredSumTimer) nativeClearTimeout(deferredSumTimer);
          deferredSumSock = sock;
          deferredSumTimer = nativeSetTimeout(flushDeferredSummaries, deferMs);
        } else {
          sendSummariesPrefetch(sock);
        }
      }
    };

    const startConvoPrefetch = (sock, cascadeId) => {
      if (!sock || sock.readyState !== 1 || !cascadeId) return;
      const csrf = window.__APP_CONFIG__?.csrfToken || '';
      if (!csrf) return;
      for (const info of prefetchStreams.values()) {
        if (info.cascadeId === cascadeId) return;
      }
      const existing = convoSnapshotCache.get(cascadeId);
      if (existing && Date.now() - existing.at < 3000) return;
      for (const [pid, info] of prefetchStreams.entries()) {
        if (info.sock === sock && !info.adoptedId) cancelPrefetchEntry(sock, pid);
      }
      const preId = '__agy_pre_' + (++preSeq);
      const timer = nativeSetTimeout(() => cancelPrefetchEntry(sock, preId), 4000);
      prefetchStreams.set(preId, { cascadeId, sock, timer, adoptedId: null, cached: false });
      try {
        sock._rawSend(JSON.stringify({
          streamId: preId,
          type: 'start',
          procedure: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
          stream: true,
          headers: {
            'x-codeium-csrf-token': [csrf],
            'content-type': ['application/connect+json'],
            'connect-protocol-version': ['1'],
          },
          payload: {
            conversationId: cascadeId,
            subscriberId: preId,
            initialStepsPageBounds: { startIndex: -50 },
            initialGeneratorMetadatasPageBounds: { startIndex: -1 },
            initialExecutorMetadatasPageBounds: { startIndex: 0, endIndexExclusive: 0 },
            trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
          },
        }));
      } catch {
        clearTimeout(timer);
        prefetchStreams.delete(preId);
      }
    };

    const mergeSummaryPayload = (targetMap, targetDeletes, payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.updates && typeof payload.updates === 'object') {
        for (const [k, v] of Object.entries(payload.updates)) {
          targetMap[k] = v;
          if (targetDeletes) targetDeletes.delete(k);
        }
      }
      if (Array.isArray(payload.deletes)) {
        for (const id of payload.deletes) {
          delete targetMap[id];
          if (targetDeletes) targetDeletes.add(id);
        }
      }
    };

    const splitPrioritySummaries = (updatesMap, priorityCascadeId, maxFirst = 50) => {
      const keys = Object.keys(updatesMap);
      if (keys.length <= 80) {
        return { immediate: updatesMap, deferred: null };
      }
      const immediate = Object.create(null);
      const deferred = Object.create(null);
      const picked = new Set();

      if (priorityCascadeId && Object.prototype.hasOwnProperty.call(updatesMap, priorityCascadeId)) {
        immediate[priorityCascadeId] = updatesMap[priorityCascadeId];
        picked.add(priorityCascadeId);
      }

      const recentTopLevel = [];
      for (const key of keys) {
        if (picked.has(key)) continue;
        const sum = updatesMap[key];
        if (!sum) continue;
        const isActiveOrWaiting = sum.notFullyIdle || (Array.isArray(sum.waitingSteps) && sum.waitingSteps.length > 0);
        const parentId = sum.trajectoryMetadata?.parentConversationId;
        if (isActiveOrWaiting || (priorityCascadeId && parentId === priorityCascadeId)) {
          immediate[key] = sum;
          picked.add(key);
        } else if (!parentId) {
          recentTopLevel.push([key, sum, sum.lastModifiedTime || sum.createdTime || '']);
        }
      }

      recentTopLevel.sort((a, b) => (b[2] < a[2] ? -1 : b[2] > a[2] ? 1 : 0));
      let added = 0;
      for (const [key, sum] of recentTopLevel) {
        if (added >= maxFirst) break;
        immediate[key] = sum;
        picked.add(key);
        added++;
      }

      let deferredCount = 0;
      for (const key of keys) {
        if (picked.has(key)) continue;
        deferred[key] = updatesMap[key];
        deferredCount++;
      }

      return deferredCount > 0 ? { immediate, deferred } : { immediate: updatesMap, deferred: null };
    };

    const scheduleDeferredSummaryChunks = (state, sock, streamId) => {
      if (!state || !state.deferredUpdates || sock.readyState !== 1) return;
      const deferredKeys = Object.keys(state.deferredUpdates);
      if (deferredKeys.length === 0) {
        state.deferredUpdates = null;
        return;
      }
      let offset = 0;
      const pumpChunk = () => {
        state.deferredTimer = 0;
        if (bootSumState !== state || state.adoptedId !== streamId || sock.readyState !== 1 || !state.deferredUpdates) {
          return;
        }
        const chunk = Object.create(null);
        let taken = 0;
        while (offset < deferredKeys.length && taken < 250) {
          const k = deferredKeys[offset++];
          if (Object.prototype.hasOwnProperty.call(state.deferredUpdates, k)) {
            chunk[k] = state.deferredUpdates[k];
            delete state.deferredUpdates[k];
            taken++;
          }
        }
        if (taken > 0) {
          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: { updates: chunk } }));
        }
        if (offset < deferredKeys.length && bootSumState === state && state.adoptedId === streamId && sock.readyState === 1) {
          state.deferredTimer = nativeSetTimeout(pumpChunk, 16);
        } else {
          state.deferredUpdates = null;
        }
      };
      state.deferredTimer = nativeSetTimeout(pumpChunk, 80);
    };

    const attachControlHandlers = (sock) => {
      if (!sock || sock.__agyControlHandlers) return sock;
      sock.__agyControlHandlers = true;
      sock._onInboundMessage = (ev) => {
        sock.__agyGotInbound = true;
        if (sock.__agyBootWatchdog) {
          nativeClearTimeout(sock.__agyBootWatchdog);
          sock.__agyBootWatchdog = 0;
        }
        if (activeControlSocket === sock) {
          lastInboundAt = Date.now();
          clearProbeTimers();
          clearStandby(true);
        }
        const raw = ev?.data;
        if (typeof raw !== 'string') return true;
        if (raw.includes('"__agy_probe_')) {
          return false;
        }
        if (raw.includes('"__agy_pre_')) {
          try {
            const parsed = JSON.parse(raw);
            const uState = parsed?.streamId ? bootUnaryStates.get(parsed.streamId) : null;
            if (uState) {
              if (parsed.type === 'data' && parsed.payload) {
                uState.payload = parsed.payload;
                uState.at = Date.now();
                agyIdbCache.putDebounced(uState.spec.idbKey, parsed.payload, 150);
              }
              if (uState.adoptedId) {
                const targetId = uState.adoptedId;
                if (parsed.type === 'end') {
                  uState.inFlight = false;
                  uState.sock = null;
                  uState.adoptedId = null;
                  streamAliases.delete(uState.spec.preId);
                  reverseAliases.delete(targetId);
                }
                parsed.streamId = targetId;
                sock._dispatchDirectMessage(JSON.stringify(parsed));
              } else if (parsed.type === 'end') {
                uState.inFlight = false;
                uState.sock = null;
              }
              return false;
            }
          } catch {}
        }
        if (bootSumState && bootSumState.sock === sock && raw.includes('"__agy_pre_sum"')) {
          if (bootSumState.adoptedId) {
            const targetId = bootSumState.adoptedId;
            if (bootSumState.deferredUpdates || bootSumState.persistFrames < 32) {
              try {
                const parsed = JSON.parse(raw);
                if (parsed?.streamId === '__agy_pre_sum' && parsed.type === 'data' && parsed.payload) {
                  if (bootSumState.deferredUpdates) {
                    if (parsed.payload.updates) {
                      for (const k of Object.keys(parsed.payload.updates)) {
                        delete bootSumState.deferredUpdates[k];
                      }
                    }
                    if (Array.isArray(parsed.payload.deletes)) {
                      for (const id of parsed.payload.deletes) {
                        delete bootSumState.deferredUpdates[id];
                      }
                    }
                  }
                  if (bootSumState.persistFrames < 32) {
                    bootSumState.persistFrames++;
                    mergeSummaryPayload(bootSumState.persistUpdates, null, parsed.payload);
                    agyIdbCache.putDebounced(
                      'boot:summaries',
                      agyIdbCache.compactSummaries(bootSumState.persistUpdates),
                      1500,
                    );
                  }
                }
              } catch {}
            }
            if (raw.includes('"streamId":"__agy_pre_sum"')) {
              sock._dispatchDirectMessage(raw.replace('"streamId":"__agy_pre_sum"', '"streamId":' + JSON.stringify(targetId)));
            } else {
              try {
                const parsed = JSON.parse(raw);
                if (parsed?.streamId === '__agy_pre_sum') {
                  parsed.streamId = targetId;
                  sock._dispatchDirectMessage(JSON.stringify(parsed));
                } else {
                  return true;
                }
              } catch {}
            }
            return false;
          }
          try {
            const parsed = JSON.parse(raw);
            if (parsed?.streamId === '__agy_pre_sum') {
              if (parsed.type === 'data' && parsed.payload) {
                bootSumState.hasData = true;
                const p = parsed.payload;
                mergeSummaryPayload(bootSumState.mergedUpdates, bootSumState.mergedDeletes, p);
                for (const k of Object.keys(p)) {
                  if (k !== 'updates' && k !== 'deletes') {
                    bootSumState.extraPayloads.push(p);
                    break;
                  }
                }
              } else if (parsed.type === 'end') {
                bootSumState.ended = true;
                if (bootSumState.timer) {
                  nativeClearTimeout(bootSumState.timer);
                  bootSumState.timer = 0;
                }
              }
              return false;
            }
          } catch {}
        }
        if (prefetchStreams.size > 0 && raw.includes('"__agy_pre_')) {
          try {
            const parsed = JSON.parse(raw);
            const info = parsed?.streamId ? prefetchStreams.get(parsed.streamId) : null;
            if (info) {
              if (info.adoptedId) {
                if (parsed.type === 'data') {
                  // Live data reached the app: block late stale IDB/microtask replays (they resurrect sent queued messages).
                  const adoptedEntry = activeStateStreams.get(info.adoptedId);
                  if (adoptedEntry) {
                    adoptedEntry.captured = true;
                    activeStateStreams.delete(info.adoptedId);
                  }
                  const openEntry = noteLiveStateFrame(info.adoptedId, parsed.payload);
                  if (parsed.payload && !info.cached) {
                    info.cached = true;
                    cacheConvoSnapshot(info.cascadeId, parsed.payload);
                    if (openEntry) openEntry.cacheValid = true;
                    if (info.cascadeId === bootCascadeId) flushDeferredSummaries();
                  }
                } else if (parsed.type === 'end') {
                  prefetchStreams.delete(parsed.streamId);
                  streamAliases.delete(parsed.streamId);
                  reverseAliases.delete(info.adoptedId);
                  if (info.appSubscriberId) subscriberAliases.delete(info.appSubscriberId);
                  openStateStreams.delete(info.adoptedId);
                  openControlStreams.delete(info.adoptedId);
                }
                parsed.streamId = info.adoptedId;
                sock._dispatchDirectMessage(JSON.stringify(parsed));
                return false;
              }
              if (parsed.type === 'data' && parsed.payload) {
                info.cached = true;
                cacheConvoSnapshot(info.cascadeId, parsed.payload);
                if (info.cascadeId === bootCascadeId) flushDeferredSummaries();
                const safePayload = sanitizeConvoSnapshot(parsed.payload);
                for (const [sid, entry] of activeStateStreams.entries()) {
                  if (entry.sock === sock && entry.cascadeId === info.cascadeId && !entry.captured) {
                    entry.captured = true;
                    activeStateStreams.delete(sid);
                    sock._dispatchDirectMessage(JSON.stringify({ streamId: sid, type: 'data', payload: safePayload }));
                  }
                }
                cancelPrefetchEntry(info.sock, parsed.streamId);
              } else if (parsed.type === 'end') {
                if (info.timer) nativeClearTimeout(info.timer);
                prefetchStreams.delete(parsed.streamId);
              }
              return false;
            }
          } catch {}
        }
        if ((activeStateStreams.size > 0 || openControlStreams.size > 0 || openStateStreams.size > 0) && raw.includes('"type":"')) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed?.type === 'data') {
              const openEntry = parsed.streamId ? noteLiveStateFrame(parsed.streamId, parsed.payload) : null;
              const entry = parsed.streamId ? activeStateStreams.get(parsed.streamId) : null;
              if (entry && !entry.captured && parsed.payload) {
                entry.captured = true;
                cacheConvoSnapshot(entry.cascadeId, parsed.payload);
                if (openEntry) openEntry.cacheValid = true;
                activeStateStreams.delete(parsed.streamId);
              }
            } else if (parsed?.type === 'end' && parsed.streamId) {
              openControlStreams.delete(parsed.streamId);
              openStateStreams.delete(parsed.streamId);
              activeStateStreams.delete(parsed.streamId);
            }
          } catch {}
        }
        return true;
      };
      sock.addEventListener('close', () => {
        if (sock.__agyBootWatchdog) {
          nativeClearTimeout(sock.__agyBootWatchdog);
          sock.__agyBootWatchdog = 0;
        }
        clearSocketTracking(sock);
        if (standbySocket === sock) {
          standbySocket = null;
          clearStandby(false);
          if (probeTimedOut && probePendingSock && probePendingSock === activeControlSocket) {
            closeStaleSocket(activeControlSocket);
          }
        }
        if (activeControlSocket === sock) {
          activeControlSocket = null;
          lastSocketCloseAt = Date.now();
          clearProbeTimers();
        }
      }, { once: true });
      return sock;
    };

    const createControlSocket = (preferWT = canUseWT && !window.__agyWtDisabled) =>
      attachControlHandlers(new WebTransportWebSocket(wtUrl, earlyWsUrl, undefined, preferWT));

    const clearProbeTimers = () => {
      if (probeTimer) {
        nativeClearTimeout(probeTimer);
        probeTimer = 0;
      }
      if (probeGraceTimer) {
        nativeClearTimeout(probeGraceTimer);
        probeGraceTimer = 0;
      }
      probePendingSock = null;
      probeTimedOut = false;
    };

    const tryHotSwapActiveSocket = (sock) => {
      if (!sock || activeControlSocket !== sock || sock.readyState !== 1) return false;
      if (!standbySocket || standbySocket.readyState !== 1 || typeof sock._hotSwapTransport !== 'function') return false;
      for (const state of bootUnaryStates.values()) {
        if (state.sock === sock && state.adoptedId && state.inFlight) return false;
      }
      // If any open conversation stream had queued messages or sends, do NOT silently replay
      // StreamAgentStateUpdates on the same streamId: a fresh initial snapshot omits empty
      // repeated queue fields in protobuf3 JSON, leaving sent messages stuck as "queued".
      for (const entry of openStateStreams.values()) {
        if (entry.sock === sock && entry.hasQueuedActivity) return false;
      }
      const donor = standbySocket;
      standbySocket = null;
      clearStandby(false);
      clearProbeTimers();
      clearPrefetchAndAliasTracking(sock);
      if (sock._hotSwapTransport(donor)) {
        lastInboundAt = Date.now();
        for (const entry of openControlStreams.values()) {
          if (entry.sock === sock) {
            try { sock._rawSend(entry.rawStart); } catch {}
          }
        }
        return true;
      }
      return false;
    };

    const closeStaleSocket = (sock) => {
      clearProbeTimers();
      if (!sock || activeControlSocket !== sock || sock.readyState !== 1) return;
      try { sock.close(4000, 'stale-probe-timeout'); } catch {}
      if (typeof sock._finishClose === 'function') {
        try { sock._finishClose(1006, 'stale-probe-timeout', false); } catch {}
      }
      if (standbySocket && standbySocket.readyState === 1) {
        nativeSetTimeout(wakeBackoffTimers, 0);
      }
    };

    const prewarmStandbySocket = (cascadeId = '') => {
      if (standbySocket || earlyWt) return;
      const fb = createControlSocket(canUseWT && !window.__agyWtDisabled);
      fb.addEventListener('open', () => {
        if (probeTimedOut && probePendingSock && probePendingSock === activeControlSocket) {
          if (tryHotSwapActiveSocket(activeControlSocket)) return;
          closeStaleSocket(activeControlSocket);
          return;
        }
        if (cascadeId) startConvoPrefetch(fb, cascadeId);
        if (!activeControlSocket || activeControlSocket.readyState !== 1) {
          wakeBackoffTimers();
        }
      }, { once: true });
      standbySocket = fb;
      standbyTimer = nativeSetTimeout(() => {
        standbyTimer = 0;
        if (standbySocket === fb && !fb._claimed) {
          standbySocket = null;
          try { fb.close(); } catch {}
        }
      }, 15000);
    };
    prewarmStandbyControlSocket = prewarmStandbySocket;

    const probeActiveSocket = (minIdleMs, opts = {}) => {
      const sock = activeControlSocket;
      if (!sock || sock.readyState !== 1) {
        if (opts.prewarmStandby) prewarmStandbySocket(opts.cascadeId || '');
        return;
      }
      if (probeTimer || probeGraceTimer || Date.now() - lastInboundAt < minIdleMs) return;
      if (opts.prewarmStandby) prewarmStandbySocket(opts.cascadeId || '');
      try {
        sock._rawSend(JSON.stringify({ streamId: '__agy_probe_' + (++probeSeq), type: 'ping' }));
      } catch {
        return;
      }
      probePendingSock = sock;
      probeTimedOut = false;
      const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 1200;
      probeTimer = nativeSetTimeout(() => {
        probeTimer = 0;
        if (activeControlSocket !== sock || sock.readyState !== 1) {
          clearProbeTimers();
          return;
        }
        if (tryHotSwapActiveSocket(sock)) return;
        if (standbySocket && standbySocket.readyState === 0) {
          probeTimedOut = true;
          probeGraceTimer = nativeSetTimeout(() => closeStaleSocket(sock), 3000);
          return;
        }
        closeStaleSocket(sock);
      }, timeoutMs);
    };
    triggerSocketProbe = probeActiveSocket;

    triggerConvoPrefetch = (cascadeId) => {
      if (!cascadeId) return;
      const sock =
        (activeControlSocket && activeControlSocket.readyState === 1 ? activeControlSocket : null) ||
        (earlyWt && earlyWt.readyState === 1 ? earlyWt : null) ||
        (standbySocket && standbySocket.readyState === 1 ? standbySocket : null);
      if (sock) startConvoPrefetch(sock, cascadeId);
    };

    prepareNotificationCascade = (cascadeId) => {
      wakeBackoffTimers();
      if (cascadeId) {
        convoSnapshotCache.delete(cascadeId);
        agyIdbCache
          .getConvoRecordAsync(cascadeId, { bypassMemory: true })
          .then((rec) => {
            if (!rec || !rec.data) return;
            const safePayload = sanitizeConvoSnapshot(rec.data);
            for (const [sid, entry] of openStateStreams.entries()) {
              if (
                entry.cascadeId === cascadeId &&
                entry.sock?.readyState === 1 &&
                rec.updatedAt > (entry.lastLiveAt || 0)
              ) {
                entry.sock._dispatchDirectMessage(JSON.stringify({ streamId: sid, type: 'data', payload: safePayload }));
              }
            }
          })
          .catch(() => null);
        triggerConvoPrefetch(cascadeId);
      }
      probeActiveSocket(1500, { timeoutMs: 600, prewarmStandby: true, cascadeId });
    };

    const trackControlSocket = (sock) => {
      if (!sock) return sock;
      attachControlHandlers(sock);
      if (activeControlSocket === sock) return sock;
      clearProbeTimers();
      activeControlSocket = sock;
      lastInboundAt = Date.now();
      const armBootWatchdog = () => {
        if (sock.__agyGotInbound || sock.__agyBootWatchdog || sock.readyState !== 1) return;
        sock.__agyBootWatchdog = nativeSetTimeout(() => {
          sock.__agyBootWatchdog = 0;
          if (activeControlSocket === sock && sock.readyState === 1 && !sock.__agyGotInbound) {
            if (sock.extensions === 'webtransport-quic') {
              window.__agyWtDisabled = true;
              try { localStorage.setItem(WT_FAIL_KEY, String(Date.now() + 15 * 60 * 1000)); } catch {}
            }
            closeStaleSocket(sock);
          }
        }, 6000);
      };
      if (sock.readyState === 1) armBootWatchdog();
      sock.addEventListener('open', () => {
        if (activeControlSocket === sock) {
          lastInboundAt = Date.now();
          armBootWatchdog();
        }
      }, { once: true });
      if (!sock.__agySendWrapped) {
        sock.__agySendWrapped = true;
        sock.send = (data) => {
          if (typeof data === 'string') {
            if (data.includes('"type":"start"')) {
              let startParsed = null;
              try {
                startParsed = JSON.parse(data);
                if (
                  startParsed?.streamId &&
                  (startParsed.stream === true ||
                    data.includes('StreamAgentStateUpdates') ||
                    data.includes('JetboxSubscribeToSummaries'))
                ) {
                  openControlStreams.set(startParsed.streamId, {
                    rawStart: data,
                    cascadeId: startParsed?.payload?.conversationId || '',
                    sock,
                  });
                }
              } catch {}
              if (data.includes('/JetboxSubscribeToSummaries')) {
                flushDeferredSummaries();
              }
              let matchedBootUnary = null;
              for (const state of bootUnaryStates.values()) {
                if (data.includes(state.spec.match)) {
                  matchedBootUnary = state;
                  break;
                }
              }
              if (matchedBootUnary) {
                try {
                  const parsed = startParsed || JSON.parse(data);
                  const streamId = parsed?.streamId;
                  if (streamId && (!parsed.payload || Object.keys(parsed.payload).length === 0)) {
                    let cachedPayload = null;
                    if (!matchedBootUnary.servedBoot) {
                      if (matchedBootUnary.payload && Date.now() - matchedBootUnary.at < 15000) {
                        cachedPayload = matchedBootUnary.payload;
                        matchedBootUnary.payload = null;
                      } else {
                        cachedPayload = agyIdbCache.getBoot(matchedBootUnary.spec.idbKey);
                      }
                    }
                    if (cachedPayload) {
                      matchedBootUnary.servedBoot = true;
                      queueMicrotask(() => {
                        if (sock.readyState === 1) {
                          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: cachedPayload }));
                          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'end', statusCode: 200 }));
                        }
                      });
                      return;
                    }
                    if (
                      !matchedBootUnary.servedBoot &&
                      matchedBootUnary.inFlight &&
                      matchedBootUnary.sock === sock &&
                      !matchedBootUnary.adoptedId
                    ) {
                      matchedBootUnary.servedBoot = true;
                      matchedBootUnary.adoptedId = streamId;
                      streamAliases.set(matchedBootUnary.spec.preId, streamId);
                      reverseAliases.set(streamId, matchedBootUnary.spec.preId);
                      return;
                    }
                  }
                } catch {}
              } else if (
                data.includes('/JetboxSubscribeToSummaries') &&
                bootSumState &&
                bootSumState.sock === sock &&
                !bootSumState.adoptedId &&
                !bootSumState.ended
              ) {
                try {
                  const parsed = startParsed || JSON.parse(data);
                  const streamId = parsed?.streamId;
                  if (streamId && (!parsed.payload || Object.keys(parsed.payload).length === 0)) {
                    bootSumState.adoptedId = streamId;
                    if (bootSumState.timer) {
                      nativeClearTimeout(bootSumState.timer);
                      bootSumState.timer = 0;
                    }
                    streamAliases.set('__agy_pre_sum', streamId);
                    reverseAliases.set(streamId, '__agy_pre_sum');
                    const bufferedUpdates = bootSumState.mergedUpdates;
                    const bufferedDeletes = [...bootSumState.mergedDeletes];
                    const bufferedExtras = bootSumState.extraPayloads;
                    const hadData = bootSumState.hasData;
                    bootSumState.persistUpdates = hadData ? { ...bufferedUpdates } : Object.create(null);
                    bootSumState.mergedUpdates = Object.create(null);
                    bootSumState.mergedDeletes = new Set();
                    bootSumState.extraPayloads = [];
                    if (hadData) {
                      const { immediate, deferred } = splitPrioritySummaries(bufferedUpdates, bootCascadeId, 50);
                      const sumRef = bootSumState;
                      sumRef.deferredUpdates = deferred;
                      agyIdbCache.putDebounced(
                        'boot:summaries',
                        agyIdbCache.compactSummaries(bufferedUpdates),
                        400,
                      );
                      queueMicrotask(() => {
                        if (sock.readyState !== 1) return;
                        const merged = { updates: immediate };
                        if (bufferedDeletes.length > 0) merged.deletes = bufferedDeletes;
                        sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: merged }));
                        for (const extra of bufferedExtras) {
                          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: extra }));
                        }
                        if (deferred) {
                          scheduleDeferredSummaryChunks(sumRef, sock, streamId);
                        }
                      });
                    } else {
                      const idbSums = agyIdbCache.getBoot('boot:summaries');
                      if (idbSums && idbSums.updates) {
                        queueMicrotask(() => {
                          if (sock.readyState === 1) {
                            sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: idbSums }));
                          }
                        });
                      }
                    }
                    return;
                  }
                } catch {}
              } else if (data.includes('StreamAgentStateUpdates')) {
                try {
                  const parsed = startParsed || JSON.parse(data);
                  const streamId = parsed?.streamId;
                  const cascadeId = parsed?.payload?.conversationId;
                  if (streamId && cascadeId) {
                    openStateStreams.set(streamId, {
                      cascadeId,
                      sock,
                      frameCount: 0,
                      lastLiveAt: 0,
                      hasQueuedActivity: false,
                      cacheValid: false,
                    });
                    let adoptedPreId = null;
                    const boundsStart = parsed?.payload?.initialStepsPageBounds?.startIndex;
                    const stdBounds = !parsed?.payload?.initialStepsPageBounds || boundsStart === -50;
                    if (stdBounds) {
                      for (const [pid, info] of prefetchStreams.entries()) {
                        if (info.sock === sock && info.cascadeId === cascadeId && !info.adoptedId) {
                          info.adoptedId = streamId;
                          if (info.timer) {
                            nativeClearTimeout(info.timer);
                            info.timer = 0;
                          }
                          streamAliases.set(pid, streamId);
                          reverseAliases.set(streamId, pid);
                          const appSubId = parsed?.payload?.subscriberId;
                          if (typeof appSubId === 'string' && appSubId) {
                            info.appSubscriberId = appSubId;
                            subscriberAliases.set(appSubId, pid);
                          }
                          adoptedPreId = pid;
                          break;
                        }
                      }
                    }
                    activeStateStreams.set(streamId, { cascadeId, captured: false, sock });
                    const ramCached = convoSnapshotCache.get(cascadeId);
                    const bootCached = ramCached && Date.now() - ramCached.at < CONVO_CACHE_TTL_MS
                      ? ramCached.payload
                      : agyIdbCache.getBoot('convo:' + cascadeId);
                    if (bootCached) {
                      const safeBootCached = sanitizeConvoSnapshot(bootCached);
                      queueMicrotask(() => {
                        const entry = activeStateStreams.get(streamId);
                        if (sock.readyState === 1 && entry && !entry.captured) {
                          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: safeBootCached }));
                        }
                      });
                    } else {
                      agyIdbCache.getConvoAsync(cascadeId).then((idbCached) => {
                        if (!idbCached || sock.readyState !== 1) return;
                        const entry = activeStateStreams.get(streamId);
                        if (entry && !entry.captured) {
                          sock._dispatchDirectMessage(JSON.stringify({ streamId, type: 'data', payload: sanitizeConvoSnapshot(idbCached) }));
                        }
                      });
                    }
                    if (adoptedPreId) return;
                  }
                } catch {}
              } else if (subscriberAliases.size > 0 && data.includes('"subscriberId"')) {
                try {
                  const parsed = startParsed || JSON.parse(data);
                  const appSubId = parsed?.payload?.subscriberId;
                  if (typeof appSubId === 'string' && subscriberAliases.has(appSubId)) {
                    parsed.payload = { ...parsed.payload, subscriberId: subscriberAliases.get(appSubId) };
                    probeActiveSocket(5000, { timeoutMs: 2000 });
                    return sock._rawSend(JSON.stringify(parsed));
                  }
                } catch {}
              } else if (
                startParsed?.procedure &&
                !READ_ONLY_RPC_RE.test(startParsed.procedure) &&
                (startParsed?.payload?.cascadeId || startParsed?.payload?.conversationId)
              ) {
                const mutatedCid = startParsed.payload.cascadeId || startParsed.payload.conversationId;
                invalidateConvoCache(mutatedCid);
                for (const entry of openStateStreams.values()) {
                  if (entry.cascadeId === mutatedCid) {
                    entry.hasQueuedActivity = true;
                    entry.cacheValid = false;
                  }
                }
              }
              probeActiveSocket(5000, { timeoutMs: 2000 });
            } else if (data.includes('"type":"cancel"')) {
              try {
                const parsed = JSON.parse(data);
                if (parsed?.streamId) {
                  openControlStreams.delete(parsed.streamId);
                  openStateStreams.delete(parsed.streamId);
                  activeStateStreams.delete(parsed.streamId);
                  if (reverseAliases.has(parsed.streamId)) {
                    const preId = reverseAliases.get(parsed.streamId);
                    reverseAliases.delete(parsed.streamId);
                    streamAliases.delete(preId);
                    if (bootSumState && bootSumState.adoptedId === parsed.streamId) {
                      if (bootSumState.timer) nativeClearTimeout(bootSumState.timer);
                      if (bootSumState.deferredTimer) nativeClearTimeout(bootSumState.deferredTimer);
                      bootSumState = null;
                    }
                    if (prefetchStreams.has(preId)) {
                      const preInfo = prefetchStreams.get(preId);
                      if (preInfo?.timer) nativeClearTimeout(preInfo.timer);
                      if (preInfo?.appSubscriberId) subscriberAliases.delete(preInfo.appSubscriberId);
                      prefetchStreams.delete(preId);
                    }
                    return sock._rawSend(JSON.stringify({ ...parsed, streamId: preId }));
                  }
                }
              } catch {}
            }
          }
          return sock._rawSend(data);
        };
      }
      return sock;
    };

    let earlyWt = null;
    let earlyCleanupTimer = 0;
    const clearEarlyTimer = () => {
      if (earlyCleanupTimer) {
        nativeClearTimeout(earlyCleanupTimer);
        earlyCleanupTimer = 0;
      }
    };

    earlyWt = createControlSocket(canUseWT && !window.__agyWtDisabled);
    earlyWt.addEventListener('open', () => {
      if (bootCascadeId) {
        startConvoPrefetch(earlyWt, bootCascadeId);
        startBootPrefetches(earlyWt, { deferSummariesMs: 250 });
      } else {
        startBootPrefetches(earlyWt);
      }
    }, { once: true });
    earlyCleanupTimer = nativeSetTimeout(() => {
      earlyCleanupTimer = 0;
      if (earlyWt && !earlyWt._claimed) {
        const stale = earlyWt;
        earlyWt = null;
        try { stale.close(); } catch {}
      }
    }, 15000);

    const WrappedWebSocket = function(url, protocols) {
      if (protocols === undefined) {
        try {
          const targetUrl = new URL(String(url), location.href);
          if (targetUrl.href === earlyWsUrl) {
            if (earlyWt && (earlyWt.readyState === 0 || earlyWt.readyState === 1)) {
              const wt = earlyWt;
              earlyWt = null;
              wt._claimed = true;
              clearEarlyTimer();
              if (wt.readyState === 1) {
                queueMicrotask(() => {
                  if (wt.readyState === 1) wt._fireRaw('open', new Event('open'));
                });
              }
              return trackControlSocket(wt);
            }
            if (standbySocket && (standbySocket.readyState === 0 || standbySocket.readyState === 1)) {
              const sb = standbySocket;
              standbySocket = null;
              sb._claimed = true;
              clearStandby(false);
              if (sb.readyState === 1) {
                queueMicrotask(() => {
                  if (sb.readyState === 1) sb._fireRaw('open', new Event('open'));
                });
              }
              return trackControlSocket(sb);
            }
            const sock = createControlSocket(canUseWT && !window.__agyWtDisabled);
            sock._claimed = true;
            return trackControlSocket(sock);
          }
        } catch {}
      }
      return protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
    };
    WrappedWebSocket.prototype = NativeWebSocket.prototype;
    WrappedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
    WrappedWebSocket.OPEN = NativeWebSocket.OPEN;
    WrappedWebSocket.CLOSING = NativeWebSocket.CLOSING;
    WrappedWebSocket.CLOSED = NativeWebSocket.CLOSED;
    window.WebSocket = WrappedWebSocket;
  }
