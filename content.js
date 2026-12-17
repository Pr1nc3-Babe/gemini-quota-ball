// content.js — Runs in gemini.google.com ISOLATED world.
//
// Pure in-page Codex-inspired floating quota ball (Shadow DOM, Trusted-Types safe)
// - Center: Gemini sparkle star icon (breathes gently while Gemini is streaming)
// - Upper shorter arc (132°): 5-hour rolling quota remaining
// - Lower longer arc (184°): Weekly quota remaining
// - Hover card: Adaptive Light/Dark popover ("用量 / Gemini 模型 / 每周限额 / 5 小时限额")
// - Click: Jumps to https://gemini.google.com/usage (supports /u/<N>/usage)
// - Drag: Smoothly repositions anywhere in the viewport and persists corner anchor

(() => {
  "use strict";
  if (window.__geminiQuotaBallCS) return;
  window.__geminiQuotaBallCS = true;

  const SRC_MAIN = "gqb-main";
  const SRC_ISO = "gqb-isolated";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const HOST_ID = "gemini-quota-ball-root";
  const BALL_SIZE = 52;
  const POPOVER_DEFAULT_WIDTH = 292;
  const POPOVER_FALLBACK_HEIGHT = 176;
  const POPOVER_GAP = 12;
  const POPOVER_MIN_GAP = 6;
  const POPOVER_TIGHT_GAP = 4;
  const POPOVER_MARGIN = 10;
  const POPOVER_MIN_MARGIN = 8;
  const POPOVER_TIGHT_MARGIN = 4;

  const POLL_ACTIVE_MS = 60 * 1000;
  const COUNTDOWN_TICK_MS = 15 * 1000;
  const EXPIRY_REFETCH_COOLDOWN_MS = 15 * 1000;
  const PARTIAL_DIVERGENCE_MS = 60 * 1000;
  const FETCH_TIMEOUT_MS = 10 * 1000;
  const RUNTIME_MESSAGE_TIMEOUT_MS = 4 * 1000;
  const POST_REPLY_LOCAL_DEDUP_MS = 4 * 1000;
  const USAGE_PATH_RE = /^(?:\/u\/\d+)?\/usage(?:\/|$)/i;
  const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1);
  const MAX_PLAUSIBLE_EPOCH_MS = Date.UTC(2100, 0, 1);
  const PRELOAD_SHORT_TYPE = "GXU_FIVE_HOURLY";
  const PRELOAD_WEEKLY_TYPE = "GXU_WEEKLY";

  const TRUSTED_SOURCES = {
    usage_api: true,
    usage_dom: true,
    compute_rpc: true,
    compute_sniff: true
  };

  let ballPosition = null;
  let currentQuota = null;
  let lastError = null;
  let isFetching = false;
  let isStreaming = false;
  let reqCounter = 0;
  let lastExpiryFetchAt = 0;
  const INSTANCE_ID =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2, 10) +
        "_" +
        Math.random().toString(36).slice(2, 10);

  const pendingRequests = new Map();
  let postReplyTimers = [];
  let postReplyCycleSeq = 0;
  let activePostReplyCycle = null;

  // Usage-page preload fetch & DOM calibration state
  let activeUsageFetch = null;
  let lastUsageFetchStartedAt = 0;
  let localBackoffUntil = 0;
  let usageDomObserver = null;
  let usageScanTimer = null;
  let lastUsageFingerprint = null;
  let lastObservedPath = location.pathname;
  let lastObservedAuth = getAuthIndex();

  // Theme & UI locale state
  let currentTheme = null;
  let themeRafPending = false;
  let themeObserver = null;
  let observedBodyEl = null;
  let currentLocale = "zh";
  let localeAppliedToWidget = false;
  let localeObserver = null;
  let observedLangEl = null;

  // UI element references
  let hostEl = null;
  let shadow = null;
  let wrapperEl = null;
  let ballBtn = null;
  let upperTrackEl = null;
  let lowerTrackEl = null;
  let upperArcEl = null;
  let lowerArcEl = null;
  let popoverEl = null;
  let captionEl = null;
  let syncStatusEl = null;
  let refreshBtnEl = null;
  let modelTitleEl = null;
  let weeklyTitleEl = null;
  let weeklyPctTextEl = null;
  let weeklyResetTextEl = null;
  let weeklyMiniTrackEl = null;
  let weeklyMiniArcEl = null;
  let shortTitleEl = null;
  let shortPctTextEl = null;
  let shortResetTextEl = null;
  let shortMiniTrackEl = null;
  let shortMiniArcEl = null;
  let hoverHideTimer = null;
  let isPopoverOpen = false;
  let isDragging = false;
  let placementRafPending = false;
  let isUpdatingPopoverPlacement = false;
  let popoverResizeObserver = null;
  let observedPopoverEl = null;
  let lastResizeObserverSize = null;
  let lastPopoverContentKey = "";
  let windowResizeBound = false;

  // ---- Account & Route helpers --------------------------------------------
  function getAuthPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function getAuthIndex() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? Number(m[1]) : 0;
  }

  function isUsagePagePath(pathname) {
    return USAGE_PATH_RE.test(pathname || "");
  }

  function getUsagePageUrl() {
    return "https://gemini.google.com" + getAuthPrefix() + "/usage";
  }

  // ---- Pure DOM / SVG helpers (Trusted-Types compliant) -------------------
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i++) {
        node.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return node;
  }

  // ---- Safe runtime messaging ---------------------------------------------
  function makeRuntimeError(code, permanent, detail) {
    const err = new Error(detail ? code + ": " + detail : code);
    err.code = code;
    err.permanent = Boolean(permanent);
    return err;
  }

  function isRuntimeAvailable() {
    return Boolean(
      typeof chrome !== "undefined" &&
        chrome &&
        chrome.runtime &&
        chrome.runtime.id &&
        typeof chrome.runtime.sendMessage === "function"
    );
  }

  function classifyRuntimeError(rawErr) {
    if (!isRuntimeAvailable()) {
      return makeRuntimeError("context_invalidated", true);
    }
    const msg =
      rawErr && typeof rawErr.message === "string"
        ? rawErr.message
        : typeof rawErr === "string"
          ? rawErr
          : "";
    if (/extension context invalidated|context_invalidated/i.test(msg)) {
      return makeRuntimeError("context_invalidated", true, msg);
    }
    return makeRuntimeError("runtime_error", false, msg);
  }

  function safeSendMessage(message, callback, options) {
    const opts = options && typeof options === "object" ? options : null;
    const hasCallback = typeof callback === "function";
    const onLateResponse =
      opts && typeof opts.onLateResponse === "function"
        ? opts.onLateResponse
        : null;
    const timeoutMs =
      opts && typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
        ? opts.timeoutMs
        : hasCallback
          ? RUNTIME_MESSAGE_TIMEOUT_MS
          : 0;

    let settled = false;
    let timer = null;

    function clearPendingTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }

    function settle(res, err) {
      if (settled) return;
      settled = true;
      clearPendingTimer();
      if (hasCallback) {
        callback(res, err);
      }
    }

    function cancel() {
      settled = true;
      clearPendingTimer();
    }

    if (!isRuntimeAvailable()) {
      if (hasCallback) {
        settle(null, makeRuntimeError("context_invalidated", true));
      }
      return cancel;
    }

    if (hasCallback && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        const timeoutErr = isRuntimeAvailable()
          ? makeRuntimeError("runtime_timeout", false)
          : makeRuntimeError("context_invalidated", true);
        settle(null, timeoutErr);
      }, timeoutMs);
    }

    try {
      chrome.runtime.sendMessage(message, (res) => {
        let lastErr = null;
        try {
          if (typeof chrome !== "undefined" && chrome && chrome.runtime) {
            lastErr = chrome.runtime.lastError || null;
          }
        } catch (readErr) {
          lastErr = readErr;
        }

        if (settled) {
          if (!lastErr && onLateResponse) {
            try {
              onLateResponse(res);
            } catch (_) {}
          }
          return;
        }

        if (lastErr) {
          settle(null, classifyRuntimeError(lastErr));
          return;
        }

        settle(res, null);
      });
    } catch (sendErr) {
      settle(null, classifyRuntimeError(sendErr));
    }

    return cancel;
  }

  // ---- Window Trust, Expiry & Freshness Helpers ---------------------------
  function isTrustedWindow(win) {
    if (!win || typeof win !== "object") return false;
    if (win.trusted === false) return false;
    if (typeof win.availPct !== "number" || !Number.isFinite(win.availPct)) return false;
    if (typeof win.updatedAt !== "number" || !Number.isFinite(win.updatedAt) || win.updatedAt <= 0) {
      return false;
    }
    return Boolean(win.source && TRUSTED_SOURCES[win.source]);
  }

  function isWindowExpired(win, nowMs) {
    return Boolean(
      win &&
        typeof win.resetsAt === "number" &&
        Number.isFinite(win.resetsAt) &&
        nowMs >= win.resetsAt
    );
  }

  function getWindowDataTimestamp(win) {
    if (!win || typeof win !== "object") return 0;
    if (typeof win.dataUpdatedAt === "number" && Number.isFinite(win.dataUpdatedAt) && win.dataUpdatedAt > 0) {
      return win.dataUpdatedAt;
    }
    if (typeof win.updatedAt === "number" && Number.isFinite(win.updatedAt) && win.updatedAt > 0) {
      return win.updatedAt;
    }
    return 0;
  }

  function getWindowObservedTimestamp(win) {
    if (!win || typeof win !== "object") return 0;
    if (typeof win.observedAt === "number" && Number.isFinite(win.observedAt) && win.observedAt > 0) {
      return win.observedAt;
    }
    return getWindowDataTimestamp(win);
  }

  function classifyWindowForDisplay(win, nowMs) {
    if (!win) {
      return { status: "missing", availPct: null, win: null, dataTs: 0, obsTs: 0 };
    }
    if (isWindowExpired(win, nowMs)) {
      return {
        status: "expired",
        availPct: null,
        win,
        dataTs: getWindowDataTimestamp(win),
        obsTs: getWindowObservedTimestamp(win)
      };
    }
    if (!isTrustedWindow(win)) {
      return { status: "legacy", availPct: null, win, dataTs: 0, obsTs: 0 };
    }
    return {
      status: "active",
      availPct: win.availPct,
      win,
      dataTs: getWindowDataTimestamp(win),
      obsTs: getWindowObservedTimestamp(win)
    };
  }

  // ---- Read-Only In-Memory /usage Relay Preload HTML Parser ---------------
  // Parses only <script type="application/json" data-bg3-relay-preload> blocks
  // from same-origin GET /usage HTML without mounting DOM or executing code.
  function parseStrictFiniteNumber(v) {
    if (v === null || v === undefined || typeof v === "boolean") return null;
    if (typeof v === "string" && v.trim() === "") return null;
    if (typeof v !== "number" && typeof v !== "string") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function parseIsoTimestampMs(val) {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    const m = trimmed.match(
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i
    );
    if (!m) return null;

    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }

    const checkDate = new Date(Date.UTC(year, month - 1, day));
    if (
      checkDate.getUTCFullYear() !== year ||
      checkDate.getUTCMonth() !== month - 1 ||
      checkDate.getUTCDate() !== day
    ) {
      return null;
    }

    const frac = m[7] || "";
    const msPart = frac ? Number(frac.slice(0, 3).padEnd(3, "0")) : 0;
    const tz = m[8].toUpperCase();
    let tzOffsetMin = 0;
    if (tz !== "Z") {
      const sign = tz[0] === "+" ? 1 : -1;
      const tzh = Number(tz.slice(1, 3));
      const tzm = Number(tz.slice(4, 6));
      if (tzh > 23 || tzm > 59) return null;
      tzOffsetMin = sign * (tzh * 60 + tzm);
    }

    const utcMs =
      Date.UTC(year, month - 1, day, hour, minute, second, msPart) -
      tzOffsetMin * 60000;
    if (
      !Number.isFinite(utcMs) ||
      utcMs < MIN_PLAUSIBLE_EPOCH_MS ||
      utcMs > MAX_PLAUSIBLE_EPOCH_MS
    ) {
      return null;
    }
    return utcMs;
  }

  function isRelayPreloadJsonScriptTag(attrsStr) {
    if (!attrsStr || typeof attrsStr !== "string") return false;
    if (!/(?:^|\s)data-bg3-relay-preload(?:\s*=|\s|$)/i.test(attrsStr)) {
      return false;
    }
    const typeMatch = attrsStr.match(
      /(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i
    );
    if (!typeMatch) return false;
    const rawType = (typeMatch[1] || typeMatch[2] || typeMatch[3] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    return rawType === "application/json";
  }

  function extractPreloadServerTimestamp(node, nowMs) {
    if (!node || typeof node !== "object") return null;
    const tsKeys = [
      "lastUpdatedAt",
      "updatedAt",
      "lastUpdatedTime",
      "asOf",
      "generatedAt"
    ];
    for (let i = 0; i < tsKeys.length; i++) {
      if (Object.prototype.hasOwnProperty.call(node, tsKeys[i])) {
        const ms = parseIsoTimestampMs(node[tsKeys[i]]);
        if (ms !== null && ms <= nowMs + 60 * 1000) {
          return ms;
        }
      }
    }
    return null;
  }

  const MAX_PRELOAD_SCRIPTS = 256;
  const MAX_PRELOAD_STREAMS = 64;
  const MAX_PRELOAD_STREAM_CHUNKS = 256;
  const MAX_PRELOAD_STREAM_CHARS = 4 * 1024 * 1024;
  const DEFAULT_PRELOAD_STREAM_KEY = "__default__";
  const PRELOAD_STREAM_ID_KEYS = [
    "streamId",
    "stream_id",
    "preloadId",
    "preload_id",
    "requestId",
    "request_id",
    "channelId",
    "channel_id",
    "streamKey",
    "stream_key",
    "stream",
    "channel",
    "id"
  ];
  const PRELOAD_START_KINDS = {
    start: true,
    begin: true,
    open: true,
    reset: true
  };
  const PRELOAD_COMPLETE_KINDS = {
    complete: true,
    end: true,
    done: true,
    close: true,
    finish: true
  };
  const PRELOAD_ERROR_KINDS = {
    error: true,
    abort: true,
    aborted: true,
    cancel: true,
    cancelled: true,
    fail: true,
    failed: true
  };

  function extractPreloadStreamId(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    for (let i = 0; i < PRELOAD_STREAM_ID_KEYS.length; i++) {
      const k = PRELOAD_STREAM_ID_KEYS[i];
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      const val = obj[k];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed) return "s:" + trimmed;
      } else if (typeof val === "number" && Number.isFinite(val)) {
        return "n:" + String(val);
      }
    }
    return null;
  }

  function createPreloadStreamState() {
    return {
      parts: [],
      totalChars: 0,
      started: false,
      depth: 0,
      stack: [],
      inString: false,
      escape: false,
      closed: false,
      overflow: false,
      corrupted: false
    };
  }

  function resetPreloadStreamState(stream) {
    stream.parts = [];
    stream.totalChars = 0;
    stream.started = false;
    stream.depth = 0;
    stream.stack = [];
    stream.inString = false;
    stream.escape = false;
    stream.closed = false;
    stream.overflow = false;
    stream.corrupted = false;
  }

  function isJsonWhitespaceCode(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
  }

  function appendPreloadStringChunk(stream, rawChunk, poolBatches, nowMs) {
    if (stream.overflow || stream.corrupted) return;

    let scanStart = 0;
    if (!stream.started) {
      while (
        scanStart < rawChunk.length &&
        isJsonWhitespaceCode(rawChunk.charCodeAt(scanStart))
      ) {
        scanStart++;
      }
      if (scanStart >= rawChunk.length) {
        // Pure whitespace outside any open stream is a safe no-op.
        return;
      }
      const firstChar = rawChunk.charAt(scanStart);
      if (firstChar !== "{" && firstChar !== "[") {
        // Cannot start a JSON object or array root; reject without poisoning subsequent events.
        return;
      }
    }

    if (
      stream.parts.length + 1 > MAX_PRELOAD_STREAM_CHUNKS ||
      stream.totalChars + rawChunk.length > MAX_PRELOAD_STREAM_CHARS
    ) {
      resetPreloadStreamState(stream);
      stream.overflow = true;
      return;
    }

    stream.parts.push(rawChunk);
    stream.totalChars += rawChunk.length;

    for (let i = scanStart; i < rawChunk.length; i++) {
      const ch = rawChunk.charAt(i);
      if (stream.inString) {
        if (stream.escape) {
          stream.escape = false;
        } else if (ch === "\\") {
          stream.escape = true;
        } else if (ch === '"') {
          stream.inString = false;
        }
        continue;
      }

      if (stream.closed) {
        if (!isJsonWhitespaceCode(rawChunk.charCodeAt(i))) {
          stream.corrupted = true;
          break;
        }
        continue;
      }

      if (ch === '"') {
        stream.inString = true;
      } else if (ch === "{") {
        stream.started = true;
        stream.depth++;
        stream.stack.push("}");
      } else if (ch === "[") {
        stream.started = true;
        stream.depth++;
        stream.stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (
          stream.stack.length === 0 ||
          stream.stack[stream.stack.length - 1] !== ch
        ) {
          stream.corrupted = true;
          break;
        }
        stream.stack.pop();
        stream.depth--;
        if (stream.depth === 0) {
          stream.closed = true;
        }
      }
    }

    if (stream.corrupted) {
      if (stream.parts.length === 1) {
        // Single self-corrupted chunk should not swallow later independent valid events.
        resetPreloadStreamState(stream);
      } else {
        stream.parts = [];
        stream.totalChars = 0;
      }
      return;
    }

    if (stream.closed) {
      const joined =
        stream.parts.length === 1 ? stream.parts[0] : stream.parts.join("");
      resetPreloadStreamState(stream);
      let parsedChunk = null;
      try {
        parsedChunk = JSON.parse(joined);
      } catch (_) {
        parsedChunk = null;
      }
      if (parsedChunk && typeof parsedChunk === "object") {
        collectUsageInfoPoolsFromChunk(parsedChunk, poolBatches, nowMs);
      }
    }
  }

  function collectUsageInfoPoolsFromChunk(root, outPools, nowMs) {
    if (!root || typeof root !== "object") return;
    const seen = new Set();
    const stack = [{ node: root, depth: 0 }];

    while (stack.length > 0) {
      const cur = stack.pop();
      const node = cur.node;
      const depth = cur.depth;
      if (!node || typeof node !== "object" || depth > 16 || seen.has(node)) {
        continue;
      }
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          if (node[i] && typeof node[i] === "object") {
            stack.push({ node: node[i], depth: depth + 1 });
          }
        }
        continue;
      }

      if (
        Object.prototype.hasOwnProperty.call(node, "getUsageInfo") &&
        node.getUsageInfo &&
        typeof node.getUsageInfo === "object" &&
        !Array.isArray(node.getUsageInfo) &&
        Array.isArray(node.getUsageInfo.pools)
      ) {
        outPools.push({
          pools: node.getUsageInfo.pools,
          serverDataUpdatedAt: extractPreloadServerTimestamp(
            node.getUsageInfo,
            nowMs
          )
        });
      }

      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i--) {
        const val = node[keys[i]];
        if (val && typeof val === "object") {
          stack.push({ node: val, depth: depth + 1 });
        }
      }
    }
  }

  function collectEventsArrays(root, outEvents) {
    if (!root || typeof root !== "object") return;
    const seen = new Set();
    const stack = [{ node: root, depth: 0, streamId: null }];

    while (stack.length > 0) {
      const cur = stack.pop();
      const node = cur.node;
      const depth = cur.depth;
      if (!node || typeof node !== "object" || depth > 6 || seen.has(node)) {
        continue;
      }
      seen.add(node);

      if (Array.isArray(node)) {
        // Push in reverse so LIFO stack pop preserves exact document/source order.
        for (let i = node.length - 1; i >= 0; i--) {
          if (node[i] && typeof node[i] === "object") {
            stack.push({ node: node[i], depth: depth + 1, streamId: cur.streamId });
          }
        }
        continue;
      }

      const ownStreamId = extractPreloadStreamId(node);
      const effectiveStreamId = ownStreamId !== null ? ownStreamId : cur.streamId;

      if (Array.isArray(node.events)) {
        outEvents.push({
          events: node.events,
          streamId: effectiveStreamId
        });
      }
      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i--) {
        if (keys[i] === "events") continue;
        const val = node[keys[i]];
        if (val && typeof val === "object") {
          stack.push({
            node: val,
            depth: depth + 1,
            streamId: effectiveStreamId
          });
        }
      }
    }
  }

  function resolvePreloadCandidates(candidates, nowMs) {
    if (!candidates || candidates.length === 0) {
      return { win: null, conflict: false };
    }

    // Collapse agreeing duplicates (same usedPct & compatible resetsAt)
    const groups = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      let merged = false;
      for (let j = 0; j < groups.length; j++) {
        const g = groups[j];
        const samePct = Math.abs(g.usedPct - c.usedPct) < 1e-6;
        const resetCompatible =
          g.resetsAt === null ||
          c.resetsAt === null ||
          Math.abs(g.resetsAt - c.resetsAt) <= 120 * 1000;
        if (samePct && resetCompatible) {
          if (g.resetsAt === null && c.resetsAt !== null) {
            g.resetsAt = c.resetsAt;
          }
          if (
            c.serverDataUpdatedAt !== null &&
            (g.serverDataUpdatedAt === null ||
              c.serverDataUpdatedAt > g.serverDataUpdatedAt)
          ) {
            g.serverDataUpdatedAt = c.serverDataUpdatedAt;
          }
          merged = true;
          break;
        }
      }
      if (!merged) {
        groups.push(Object.assign({}, c));
      }
    }

    if (groups.length === 1) {
      return { win: groups[0], conflict: false };
    }

    // Multiple conflicting candidates: only resolve if there is a reliable timestamp basis.
    const allHaveServerTs = groups.every(
      (g) => typeof g.serverDataUpdatedAt === "number" && g.serverDataUpdatedAt > 0
    );
    if (allHaveServerTs) {
      groups.sort((a, b) => b.serverDataUpdatedAt - a.serverDataUpdatedAt);
      if (groups[0].serverDataUpdatedAt > groups[1].serverDataUpdatedAt) {
        return { win: groups[0], conflict: false };
      }
    }

    const unexpired = groups.filter(
      (g) => typeof g.resetsAt === "number" && g.resetsAt > nowMs
    );
    const expired = groups.filter(
      (g) => typeof g.resetsAt === "number" && g.resetsAt <= nowMs
    );
    if (unexpired.length === 1 && expired.length === groups.length - 1) {
      return { win: unexpired[0], conflict: false };
    }

    // Ambiguous conflict without reliable time basis: refuse to guess.
    return { win: null, conflict: true };
  }

  function extractUsageFromPreloadHtml(htmlText, nowMs) {
    if (typeof htmlText !== "string" || !htmlText) {
      return { short: null, weekly: null, conflict: false, observedAt: nowMs, serverDataUpdatedAt: null };
    }
    if (htmlText.indexOf("data-bg3-relay-preload") === -1) {
      return { short: null, weekly: null, conflict: false, observedAt: nowMs, serverDataUpdatedAt: null };
    }

    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    const poolBatches = [];
    const streamsByKey = new Map();
    let scriptCount = 0;
    let match;

    function getStreamState(streamKey) {
      let s = streamsByKey.get(streamKey);
      if (!s) {
        if (streamsByKey.size >= MAX_PRELOAD_STREAMS) return null;
        s = createPreloadStreamState();
        streamsByKey.set(streamKey, s);
      }
      return s;
    }

    while ((match = scriptRe.exec(htmlText)) !== null) {
      if (!isRelayPreloadJsonScriptTag(match[1])) continue;
      if (++scriptCount > MAX_PRELOAD_SCRIPTS) break;
      const rawJson = (match[2] || "").trim();
      if (!rawJson) continue;
      let parsedScript;
      try {
        parsedScript = JSON.parse(rawJson);
      } catch (_) {
        continue;
      }

      const eventContainers = [];
      collectEventsArrays(parsedScript, eventContainers);

      for (let i = 0; i < eventContainers.length; i++) {
        const container = eventContainers[i];
        const events = container.events;
        const containerStreamId = container.streamId;

        for (let j = 0; j < events.length; j++) {
          const ev = events[j];
          if (!ev || typeof ev !== "object" || Array.isArray(ev)) continue;

          const kind =
            typeof ev.kind === "string" ? ev.kind.trim().toLowerCase() : "";
          if (!kind) continue;

          const evStreamId = extractPreloadStreamId(ev);
          const streamKey =
            evStreamId !== null
              ? evStreamId
              : containerStreamId !== null
                ? containerStreamId
                : DEFAULT_PRELOAD_STREAM_KEY;

          if (PRELOAD_START_KINDS[kind] || PRELOAD_ERROR_KINDS[kind] || PRELOAD_COMPLETE_KINDS[kind]) {
            const existingStream = streamsByKey.get(streamKey);
            if (existingStream) {
              // Any completed root JSON value was already parsed and flushed on close;
              // any remaining buffer here is incomplete, corrupted, or overflowed and must be discarded.
              resetPreloadStreamState(existingStream);
            }
            continue;
          }

          if (kind !== "chunk") continue;

          const stream = getStreamState(streamKey);
          if (!stream) continue;

          if (typeof ev.chunk === "string") {
            appendPreloadStringChunk(stream, ev.chunk, poolBatches, nowMs);
          } else if (ev.chunk && typeof ev.chunk === "object") {
            if (stream.started || stream.corrupted || stream.overflow) {
              resetPreloadStreamState(stream);
            }
            collectUsageInfoPoolsFromChunk(ev.chunk, poolBatches, nowMs);
          } else if (stream.started) {
            // Missing or invalid chunk inside an open string stream marks it incomplete.
            resetPreloadStreamState(stream);
            stream.corrupted = true;
          }
        }
      }
    }

    const shortCandidates = [];
    const weeklyCandidates = [];

    for (let i = 0; i < poolBatches.length; i++) {
      const batch = poolBatches[i];
      const pools = batch.pools;
      for (let j = 0; j < pools.length; j++) {
        const pool = pools[j];
        if (!pool || typeof pool !== "object" || Array.isArray(pool)) continue;

        let kind = null;
        if (pool.poolType === PRELOAD_SHORT_TYPE) kind = "short";
        else if (pool.poolType === PRELOAD_WEEKLY_TYPE) kind = "weekly";
        else continue;

        if (!Object.prototype.hasOwnProperty.call(pool, "percentageUsed")) {
          continue;
        }
        const ratio = parseStrictFiniteNumber(pool.percentageUsed);
        // Official getUsageInfo.pools percentageUsed is verified [0, 1] ratio only.
        if (ratio === null || ratio < 0 || ratio > 1) continue;

        const usedPct = Number((ratio * 100).toPrecision(12));
        const rawReset =
          pool.gxu && typeof pool.gxu === "object"
            ? pool.gxu.windowRefreshesAt
            : null;
        const resetsAt = parseIsoTimestampMs(rawReset);
        const poolServerTs =
          extractPreloadServerTimestamp(pool, nowMs) || batch.serverDataUpdatedAt;

        const candidate = {
          usedPct,
          resetsAt,
          serverDataUpdatedAt: poolServerTs
        };
        if (kind === "short") shortCandidates.push(candidate);
        else weeklyCandidates.push(candidate);
      }
    }

    const shortRes = resolvePreloadCandidates(shortCandidates, nowMs);
    const weeklyRes = resolvePreloadCandidates(weeklyCandidates, nowMs);

    const serverTimestamps = [];
    if (shortRes.win && shortRes.win.serverDataUpdatedAt) {
      serverTimestamps.push(shortRes.win.serverDataUpdatedAt);
    }
    if (weeklyRes.win && weeklyRes.win.serverDataUpdatedAt) {
      serverTimestamps.push(weeklyRes.win.serverDataUpdatedAt);
    }

    return {
      short: shortRes.win,
      weekly: weeklyRes.win,
      conflict: Boolean(shortRes.conflict || weeklyRes.conflict),
      observedAt: nowMs,
      serverDataUpdatedAt:
        serverTimestamps.length > 0 ? Math.max.apply(null, serverTimestamps) : null
    };
  }

  // ---- Official /usage Page DOM Calibration (No Fixed Selectors) ----------
  const SHORT_LABEL_RE =
    /^(?:当前用量|5\s*小时(?:滚动)?(?:限额|用量)|current\s+usage|5[\s-]*hour\s+(?:rolling\s+)?(?:limit|usage))$/i;
  const WEEKLY_LABEL_RE =
    /^(?:每周(?:限额|用量)|周(?:限额|用量)|weekly\s+(?:limit|usage))$/i;
  const SKIP_TAGS = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
    SVG: true,
    NAV: true,
    ASIDE: true,
    FOOTER: true
  };
  const EN_MONTHS = {
    jan: 0,
    january: 0,
    feb: 1,
    february: 1,
    mar: 2,
    march: 2,
    apr: 3,
    april: 3,
    may: 4,
    jun: 5,
    june: 5,
    jul: 6,
    july: 6,
    aug: 7,
    august: 7,
    sep: 8,
    sept: 8,
    september: 8,
    oct: 9,
    october: 9,
    nov: 10,
    november: 10,
    dec: 11,
    december: 11
  };

  function normalizeText(s) {
    return String(s || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function isExcludedUsageNode(node) {
    if (!node || node.nodeType !== 1) return true;
    if (node.id === HOST_ID) return true;
    if (SKIP_TAGS[node.tagName]) return true;
    if (node.hasAttribute && (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true")) {
      return true;
    }
    if (node.style && (node.style.display === "none" || node.style.visibility === "hidden")) {
      return true;
    }
    return false;
  }

  function getSpacedVisibleText(root) {
    if (!root) return "";
    const parts = [];
    const stack = [root];
    let steps = 0;
    while (stack.length > 0 && steps < 2000) {
      steps++;
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.nodeType === 3) {
        const t = normalizeText(cur.nodeValue !== undefined ? cur.nodeValue : cur.textContent);
        if (t) parts.push(t);
        continue;
      }
      if (cur.nodeType === 1) {
        if (isExcludedUsageNode(cur)) continue;
        const nodes = cur.childNodes && cur.childNodes.length ? cur.childNodes : cur.children;
        if (nodes && nodes.length > 0) {
          for (let i = nodes.length - 1; i >= 0; i--) {
            stack.push(nodes[i]);
          }
        } else if (cur.textContent) {
          const t = normalizeText(cur.textContent);
          if (t) parts.push(t);
        }
      }
    }
    return parts.join(" ").trim();
  }

  function collectVisibleElements(root) {
    const list = [];
    if (!root) return list;
    const stack = [root];
    while (stack.length > 0 && list.length < 4000) {
      const cur = stack.pop();
      if (!cur || isExcludedUsageNode(cur)) continue;
      list.push(cur);
      const children = cur.children || [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
    return list;
  }

  function extractQualifiedUsedPct(text) {
    const matches = [];
    const usedPatterns = [
      /(?:已使用|已用)\s*(\d+(?:\.\d+)?)\s*%/g,
      /(\d+(?:\.\d+)?)\s*%\s*(?:已使用|已用)/g,
      /(\d+(?:\.\d+)?)\s*%\s*used\b/gi,
      /\bused\s*(\d+(?:\.\d+)?)\s*%/gi
    ];
    const remainPatterns = [
      /(?:剩余|可用)\s*(\d+(?:\.\d+)?)\s*%/g,
      /(\d+(?:\.\d+)?)\s*%\s*(?:剩余|可用)/g,
      /(\d+(?:\.\d+)?)\s*%\s*(?:remaining|available|left)\b/gi,
      /\b(?:remaining|available)\s*(\d+(?:\.\d+)?)\s*%/gi
    ];

    for (let i = 0; i < usedPatterns.length; i++) {
      let m;
      while ((m = usedPatterns[i].exec(text)) !== null) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val >= 0 && val <= 100) {
          matches.push(val);
        }
      }
    }
    for (let i = 0; i < remainPatterns.length; i++) {
      let m;
      while ((m = remainPatterns[i].exec(text)) !== null) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val >= 0 && val <= 100) {
          matches.push(100 - val);
        }
      }
    }

    if (matches.length === 0) return null;
    const first = matches[0];
    for (let i = 1; i < matches.length; i++) {
      if (Math.abs(matches[i] - first) > 1e-6) {
        return null; // Ambiguous multiple distinct percentages in same block
      }
    }
    return first;
  }

  function adjustHourForPeriod(hour, period) {
    let h = hour;
    if (!period) return h;
    const p = period.toLowerCase();
    if ((p === "pm" || p === "下午" || p === "晚上") && h < 12) {
      h += 12;
    } else if ((p === "am" || p === "上午" || p === "凌晨") && h === 12) {
      h = 0;
    }
    return h;
  }

  function parseUsageResetFromText(text, nowMs, kind) {
    const nowDate = new Date(nowMs);

    // 1. Relative Chinese duration: "3 小时 15 分钟后重置" / "2 天 4 小时后重置"
    const zhRel = text.match(
      /(?:(\d+)\s*天)?\s*(?:(\d+)\s*小时)?\s*(?:(\d+)\s*分钟)?\s*后重置/
    );
    if (zhRel && (zhRel[1] || zhRel[2] || zhRel[3])) {
      const d = Number(zhRel[1] || 0);
      const h = Number(zhRel[2] || 0);
      const m = Number(zhRel[3] || 0);
      const deltaMs = ((d * 24 + h) * 60 + m) * 60 * 1000;
      if (deltaMs > 0) {
        return { resetsAt: nowMs + deltaMs, resetsAtText: zhRel[0].trim() };
      }
    }

    // 2. Relative English duration: "Resets in 3 hr 15 min" / "Resets in 2 days 4 hours"
    const enRel = text.match(
      /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:r|rs|our|ours)?)?\s*(?:(\d+)\s*m(?:in|ins|inute|inutes)?)?/i
    );
    if (enRel && (enRel[1] || enRel[2] || enRel[3])) {
      const d = Number(enRel[1] || 0);
      const h = Number(enRel[2] || 0);
      const m = Number(enRel[3] || 0);
      const deltaMs = ((d * 24 + h) * 60 + m) * 60 * 1000;
      if (deltaMs > 0) {
        return { resetsAt: nowMs + deltaMs, resetsAtText: enRel[0].trim() };
      }
    }

    // 3. Chinese month-day + time: "12月18日 19:01 重置"
    const zhDate = text.match(
      /(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:(上午|下午|晚上|凌晨)\s*)?(\d{1,2}):(\d{2})\s*重置/
    );
    if (zhDate) {
      const month = Number(zhDate[1]) - 1;
      const day = Number(zhDate[2]);
      const hour = adjustHourForPeriod(Number(zhDate[4]), zhDate[3]);
      const minute = Number(zhDate[5]);
      if (month >= 0 && month <= 11 && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        let candidate = new Date(nowDate.getFullYear(), month, day, hour, minute, 0, 0).getTime();
        if (candidate < nowMs - 180 * 86400 * 1000) {
          candidate = new Date(nowDate.getFullYear() + 1, month, day, hour, minute, 0, 0).getTime();
        }
        return { resetsAt: candidate, resetsAtText: zhDate[0].trim() };
      }
    }

    // 4. Chinese today/tomorrow/bare HH:MM: "22:01 重置" / "明天 01:30 重置"
    const zhTime = text.match(
      /(?:(今天|明天|后天)\s*)?(?:(上午|下午|晚上|凌晨)\s*)?(\d{1,2}):(\d{2})\s*重置/
    );
    if (zhTime) {
      const dayWord = zhTime[1] || "";
      const hour = adjustHourForPeriod(Number(zhTime[3]), zhTime[2]);
      const minute = Number(zhTime[4]);
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        let dayOffset = 0;
        if (dayWord === "明天") dayOffset = 1;
        else if (dayWord === "后天") dayOffset = 2;
        let candidate = new Date(
          nowDate.getFullYear(),
          nowDate.getMonth(),
          nowDate.getDate() + dayOffset,
          hour,
          minute,
          0,
          0
        ).getTime();
        if (!dayWord && candidate < nowMs - 10 * 60 * 1000) {
          const nextDay = candidate + 24 * 60 * 60 * 1000;
          if (kind !== "short" || nextDay - nowMs <= 6.5 * 60 * 60 * 1000) {
            candidate = nextDay;
          }
        }
        return { resetsAt: candidate, resetsAtText: zhTime[0].trim() };
      }
    }

    // 5. English month-day + time: "Resets Dec 18, 7:01 PM" / "Resets on Dec 18 at 19:01"
    const enDate = text.match(
      /resets?\s+(?:on\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?(?:,?\s*(?:at\s+)?)?(\d{1,2}):(\d{2})\s*(AM|PM)?/i
    );
    if (enDate) {
      const month = EN_MONTHS[enDate[1].toLowerCase()];
      const day = Number(enDate[2]);
      const year = enDate[3] ? Number(enDate[3]) : nowDate.getFullYear();
      const hour = adjustHourForPeriod(Number(enDate[4]), enDate[6]);
      const minute = Number(enDate[5]);
      if (month !== undefined && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        let candidate = new Date(year, month, day, hour, minute, 0, 0).getTime();
        if (!enDate[3] && candidate < nowMs - 180 * 86400 * 1000) {
          candidate = new Date(year + 1, month, day, hour, minute, 0, 0).getTime();
        }
        return { resetsAt: candidate, resetsAtText: enDate[0].trim() };
      }
    }

    // 6. English time-only: "Resets at 10:01 PM" / "Resets tomorrow at 2:15 AM"
    const enTime = text.match(
      /resets?\s+(?:(today|tomorrow)\s+)?(?:at\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)?/i
    );
    if (enTime) {
      const dayWord = (enTime[1] || "").toLowerCase();
      const hour = adjustHourForPeriod(Number(enTime[2]), enTime[4]);
      const minute = Number(enTime[3]);
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        const dayOffset = dayWord === "tomorrow" ? 1 : 0;
        let candidate = new Date(
          nowDate.getFullYear(),
          nowDate.getMonth(),
          nowDate.getDate() + dayOffset,
          hour,
          minute,
          0,
          0
        ).getTime();
        if (!dayWord && candidate < nowMs - 10 * 60 * 1000) {
          const nextDay = candidate + 24 * 60 * 60 * 1000;
          if (kind !== "short" || nextDay - nowMs <= 6.5 * 60 * 60 * 1000) {
            candidate = nextDay;
          }
        }
        return { resetsAt: candidate, resetsAtText: enTime[0].trim() };
      }
    }

    return { resetsAt: null, resetsAtText: null };
  }

  function extractDeclaredUpdateAge(elements) {
    for (let i = 0; i < elements.length; i++) {
      const elNode = elements[i];
      const txt = getSpacedVisibleText(elNode);
      if (!txt || txt.length > 140) continue;

      if (/刚刚更新/.test(txt)) {
        return { declaredAgeMs: 0, declaredAgeText: "刚刚更新" };
      }
      const zhSec = txt.match(/(\d+)\s*秒前更新/);
      if (zhSec) {
        return {
          declaredAgeMs: Number(zhSec[1]) * 1000,
          declaredAgeText: zhSec[0]
        };
      }
      const zhMin = txt.match(/(\d+)\s*分钟前更新/);
      if (zhMin) {
        return {
          declaredAgeMs: Number(zhMin[1]) * 60 * 1000,
          declaredAgeText: zhMin[0]
        };
      }
      const zhHour = txt.match(/(\d+)\s*小时前更新/);
      if (zhHour) {
        return {
          declaredAgeMs: Number(zhHour[1]) * 60 * 60 * 1000,
          declaredAgeText: zhHour[0]
        };
      }
      const zhDay = txt.match(/(\d+)\s*天前更新/);
      if (zhDay) {
        return {
          declaredAgeMs: Number(zhDay[1]) * 24 * 60 * 60 * 1000,
          declaredAgeText: zhDay[0]
        };
      }

      if (/updated\s+just\s+now/i.test(txt)) {
        return { declaredAgeMs: 0, declaredAgeText: "Updated just now" };
      }
      const enSec = txt.match(/updated\s+(\d+)\s*s(?:ec|ecs|econd|econds)?\s+ago/i);
      if (enSec) {
        return {
          declaredAgeMs: Number(enSec[1]) * 1000,
          declaredAgeText: enSec[0]
        };
      }
      const enMin = txt.match(/updated\s+(\d+)\s*m(?:in|ins|inute|inutes)?\s+ago/i);
      if (enMin) {
        return {
          declaredAgeMs: Number(enMin[1]) * 60 * 1000,
          declaredAgeText: enMin[0]
        };
      }
      const enHour = txt.match(/updated\s+(\d+)\s*h(?:r|rs|our|ours)?\s+ago/i);
      if (enHour) {
        return {
          declaredAgeMs: Number(enHour[1]) * 60 * 60 * 1000,
          declaredAgeText: enHour[0]
        };
      }
      const enDay = txt.match(/updated\s+(\d+)\s*d(?:ay|ays)?\s+ago/i);
      if (enDay) {
        return {
          declaredAgeMs: Number(enDay[1]) * 24 * 60 * 60 * 1000,
          declaredAgeText: enDay[0]
        };
      }
    }
    return { declaredAgeMs: null, declaredAgeText: null };
  }

  function normalizeChinesePrefixResetText(text) {
    if (typeof text !== "string" || text.indexOf("重置时间") === -1) {
      return text;
    }

    // 1. 中文前缀 + 月日 + 时间，例如："重置时间：12月18日19:01"、"重置时间: 12 月 18 日 下午 7:01"
    let normalized = text.replace(
      /重置时间\s*[:：]\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:(上午|下午|晚上|凌晨)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)(?:\s*重置)?/g,
      (_match, month, day, period, hour, minute) => {
        const periodPart = period ? period + " " : "";
        return (
          month + "月" + day + "日 " + periodPart + hour + ":" + minute + " 重置"
        );
      }
    );

    // 2. 中文前缀 + 可选日期词/时段 + 时间，例如："重置时间：22:01"、"重置时间: 明天 01:30"
    normalized = normalized.replace(
      /重置时间\s*[:：]\s*(?:(今天|明天|后天)\s*)?(?:(上午|下午|晚上|凌晨)\s*)?(\d{1,2})\s*[:：]\s*(\d{2})(?!\d)(?:\s*重置)?/g,
      (_match, dayWord, period, hour, minute) => {
        const dayPart = dayWord ? dayWord + " " : "";
        const periodPart = period ? period + " " : "";
        return dayPart + periodPart + hour + ":" + minute + " 重置";
      }
    );

    return normalized;
  }

  function findWindowFromLabelAnchor(anchorEl, kind, otherLabelRe, nowMs) {
    let cur = anchorEl;
    let foundUsedPct = null;

    for (let depth = 0; depth <= 6 && cur; depth++) {
      if (isExcludedUsageNode(cur)) break;
      const txt = getSpacedVisibleText(cur);
      if (txt.length > 240) break;

      // Ensure we haven't climbed high enough to enclose the sibling quota row.
      const subNodes = collectVisibleElements(cur);
      let containsOtherLabel = false;
      for (let i = 0; i < subNodes.length; i++) {
        if (subNodes[i] === anchorEl) continue;
        const subTxt = normalizeText(subNodes[i].textContent);
        if (subTxt.length <= 32 && otherLabelRe.test(subTxt)) {
          containsOtherLabel = true;
          break;
        }
      }
      if (containsOtherLabel) break;

      const usedPct = extractQualifiedUsedPct(txt);
      if (foundUsedPct === null) {
        if (usedPct === null) {
          cur = cur.parentElement;
          continue;
        }
        foundUsedPct = usedPct;
      } else if (usedPct === null || Math.abs(usedPct - foundUsedPct) > 1e-6) {
        // Stop climbing if an ancestor mixes in another distinct percentage.
        break;
      }

      const resetInfo = parseUsageResetFromText(
        normalizeChinesePrefixResetText(txt),
        nowMs,
        kind
      );
      if (resetInfo.resetsAt !== null || resetInfo.resetsAtText !== null) {
        return {
          usedPct: foundUsedPct,
          resetsAt: resetInfo.resetsAt,
          resetsAtText: resetInfo.resetsAtText
        };
      }

      cur = cur.parentElement;
    }

    if (foundUsedPct !== null) {
      return {
        usedPct: foundUsedPct,
        resetsAt: null,
        resetsAtText: null
      };
    }
    return null;
  }

  function parseUsagePageFromDom(nowMs) {
    if (!isUsagePagePath(location.pathname)) return null;
    if (!document.body) return null;

    const scanRoot =
      (document.querySelector && document.querySelector("main, [role='main']")) ||
      document.body;
    const elements = collectVisibleElements(scanRoot);
    if (elements.length === 0) return null;

    let shortWin = null;
    let weeklyWin = null;

    for (let i = 0; i < elements.length; i++) {
      const node = elements[i];
      // Prefer leaf-ish label nodes to avoid matching whole-section wrappers.
      if (node.children && node.children.length > 2) continue;
      const txt = normalizeText(node.textContent);
      if (!txt || txt.length > 32) continue;

      if (!shortWin && SHORT_LABEL_RE.test(txt)) {
        const parsed = findWindowFromLabelAnchor(node, "short", WEEKLY_LABEL_RE, nowMs);
        if (parsed) shortWin = parsed;
      } else if (!weeklyWin && WEEKLY_LABEL_RE.test(txt)) {
        const parsed = findWindowFromLabelAnchor(node, "weekly", SHORT_LABEL_RE, nowMs);
        if (parsed) weeklyWin = parsed;
      }

      if (shortWin && weeklyWin) break;
    }

    if (!shortWin && !weeklyWin) return null;

    const declared = extractDeclaredUpdateAge(elements);
    return {
      short: shortWin,
      weekly: weeklyWin,
      declaredAgeMs: declared.declaredAgeMs,
      declaredAgeText: declared.declaredAgeText,
      observedAt: nowMs
    };
  }

  function clearPostReplyTimers() {
    for (let i = 0; i < postReplyTimers.length; i++) {
      clearTimeout(postReplyTimers[i]);
    }
    postReplyTimers = [];
  }

  function captureQuotaSnapshot(quota, nowMs) {
    if (!quota || typeof quota !== "object") {
      return {
        hasBoth: false,
        shortUsedPct: null,
        shortResetsAt: null,
        weeklyUsedPct: null,
        weeklyResetsAt: null
      };
    }
    const sInfo = classifyWindowForDisplay(quota.short, nowMs);
    const wInfo = classifyWindowForDisplay(quota.weekly, nowMs);
    return {
      hasBoth: sInfo.status === "active" && wInfo.status === "active",
      shortUsedPct: sInfo.status === "active" ? sInfo.win.usedPct : null,
      shortResetsAt: sInfo.status === "active" ? sInfo.win.resetsAt : null,
      weeklyUsedPct: wInfo.status === "active" ? wInfo.win.usedPct : null,
      weeklyResetsAt: wInfo.status === "active" ? wInfo.win.resetsAt : null
    };
  }

  function isSameResetMs(a, b) {
    if (a === null && b === null) return true;
    if (typeof a === "number" && typeof b === "number") {
      return Math.abs(a - b) <= 120 * 1000;
    }
    return false;
  }

  function hasQuotaChangedFromSnapshot(baseline, quota, nowMs) {
    const next = captureQuotaSnapshot(quota, nowMs);
    if (!next.hasBoth) return false;
    if (!baseline || !baseline.hasBoth) return true;
    const shortPctChanged =
      Math.abs(next.shortUsedPct - baseline.shortUsedPct) >= 1e-6;
    const weeklyPctChanged =
      Math.abs(next.weeklyUsedPct - baseline.weeklyUsedPct) >= 1e-6;
    const shortResetChanged = !isSameResetMs(
      next.shortResetsAt,
      baseline.shortResetsAt
    );
    const weeklyResetChanged = !isSameResetMs(
      next.weeklyResetsAt,
      baseline.weeklyResetsAt
    );
    return (
      shortPctChanged ||
      weeklyPctChanged ||
      shortResetChanged ||
      weeklyResetChanged
    );
  }

  function maybeSatisfyPostReplyCycle(quota, hasBothIncomingWindows, nowMs, cycleId) {
    if (!activePostReplyCycle || activePostReplyCycle.satisfied) return;
    if (activePostReplyCycle.authuser !== getAuthIndex()) return;
    if (
      cycleId !== undefined &&
      cycleId !== null &&
      activePostReplyCycle.id !== cycleId
    ) {
      return;
    }
    if (!hasBothIncomingWindows) return;
    if (hasQuotaChangedFromSnapshot(activePostReplyCycle.baseline, quota, nowMs)) {
      activePostReplyCycle.satisfied = true;
      clearPostReplyTimers();
    }
  }

  function forwardUsageCalibration(payload, ownerFetchState) {
    const authuser =
      payload.authuser !== undefined ? Number(payload.authuser) : getAuthIndex();

    function finishOwnerFetch() {
      if (!ownerFetchState) return false;
      ownerFetchState.cancelMessage = null;
      if (ownerFetchState.settled || activeUsageFetch !== ownerFetchState) {
        return false;
      }
      ownerFetchState.settled = true;
      ownerFetchState.fetching = false;
      activeUsageFetch = null;
      syncIsFetching();
      return true;
    }

    if (authuser !== getAuthIndex()) {
      finishOwnerFetch();
      renderUI();
      return;
    }

    const validSentAt =
      typeof payload.sentAt === "number" &&
      Number.isFinite(payload.sentAt) &&
      payload.sentAt > 0
        ? payload.sentAt
        : null;
    const payloadObservedAt = payload.observedAt || Date.now();
    const hasBothIncoming = Boolean(payload.short && payload.weekly);
    const cycleId =
      payload.postReplyCycleId !== undefined ? payload.postReplyCycleId : null;

    const cancelCal = safeSendMessage(
      {
        type: "usage_calibration",
        authuser,
        authPrefix:
          payload.authPrefix !== undefined ? payload.authPrefix : getAuthPrefix(),
        source: payload.source || "usage_dom",
        fetchVerified: Boolean(payload.fetchVerified),
        sentAt: validSentAt,
        reqId: payload.reqId || null,
        leaseToken: payload.leaseToken || null,
        short: payload.short || null,
        weekly: payload.weekly || null,
        observedAt: payloadObservedAt,
        serverDataUpdatedAt:
          payload.serverDataUpdatedAt !== undefined
            ? payload.serverDataUpdatedAt
            : null,
        declaredAgeMs:
          payload.declaredAgeMs !== undefined ? payload.declaredAgeMs : null,
        declaredAgeText:
          payload.declaredAgeText !== undefined ? payload.declaredAgeText : null
      },
      (res, err) => {
        if (ownerFetchState) {
          ownerFetchState.cancelMessage = null;
          if (ownerFetchState.settled || activeUsageFetch !== ownerFetchState) {
            return;
          }
        }
        if (authuser !== getAuthIndex()) {
          finishOwnerFetch();
          renderUI();
          return;
        }

        finishOwnerFetch();

        if (err) {
          if (
            err.code === "runtime_timeout" &&
            (payload.reqId || payload.leaseToken)
          ) {
            safeSendMessage({
              type: "release_usage_fetch",
              authuser,
              reqId: payload.reqId || null,
              leaseToken: payload.leaseToken || null
            });
          }
          if (err.code === "context_invalidated") {
            lastError = "context_invalidated";
          } else if (
            payload.fetchVerified &&
            !isFetching &&
            (validSentAt === null || !isSentBeforeCurrentQuota(validSentAt))
          ) {
            lastError = err.code || "runtime_error";
          }
          renderUI();
          return;
        }

        if (!res) {
          if (
            payload.fetchVerified &&
            !isFetching &&
            (validSentAt === null || !isSentBeforeCurrentQuota(validSentAt))
          ) {
            lastError = "runtime_error";
          }
          renderUI();
          return;
        }

        if (res.ignored) {
          if (
            res.quota &&
            Number(res.quota.authuser || 0) === authuser &&
            getQuotaObservedAt(res.quota) > getQuotaObservedAt(currentQuota)
          ) {
            currentQuota = res.quota;
            if (!res.quota.error) {
              lastError = null;
            }
          }
          renderUI();
          return;
        }

        if (res.ok === true && res.quota) {
          const confirmNowMs = Date.now();
          const appliedCurrent =
            Number(res.quota.authuser || 0) === authuser &&
            isQuotaNotOlderThanCurrent(res.quota);
          if (appliedCurrent) {
            currentQuota = res.quota;
            lastError = res.quota.error || null;
            if (payload.fetchVerified && !res.quota.error) {
              localBackoffUntil = 0;
            }
          }
          if (!res.reobservedOnly) {
            maybeSatisfyPostReplyCycle(
              res.quota,
              hasBothIncoming,
              confirmNowMs,
              cycleId
            );
          }
          renderUI();
          return;
        }

        if (
          payload.fetchVerified &&
          !isFetching &&
          (validSentAt === null || !isSentBeforeCurrentQuota(validSentAt))
        ) {
          lastError = (res && res.error) || "storage_error";
        }
        renderUI();
      },
      { timeoutMs: RUNTIME_MESSAGE_TIMEOUT_MS }
    );

    if (ownerFetchState && !ownerFetchState.settled && activeUsageFetch === ownerFetchState) {
      ownerFetchState.cancelMessage = cancelCal;
    }
  }

  function scanUsagePageAndCalibrate() {
    usageScanTimer = null;
    if (!isUsagePagePath(location.pathname)) return;
    const nowMs = Date.now();
    const parsed = parseUsagePageFromDom(nowMs);
    if (!parsed) return;

    const fingerprint = JSON.stringify({
      a: getAuthIndex(),
      s: parsed.short
        ? [parsed.short.usedPct, parsed.short.resetsAtText || parsed.short.resetsAt]
        : null,
      w: parsed.weekly
        ? [parsed.weekly.usedPct, parsed.weekly.resetsAtText || parsed.weekly.resetsAt]
        : null,
      d: parsed.declaredAgeText || null
    });

    if (fingerprint === lastUsageFingerprint) return;
    lastUsageFingerprint = fingerprint;

    forwardUsageCalibration({
      source: "usage_dom",
      authuser: getAuthIndex(),
      authPrefix: getAuthPrefix(),
      short: parsed.short,
      weekly: parsed.weekly,
      observedAt: parsed.observedAt,
      declaredAgeMs: parsed.declaredAgeMs,
      declaredAgeText: parsed.declaredAgeText
    });
  }

  function scheduleUsageDomScan(delayMs) {
    if (!isUsagePagePath(location.pathname)) return;
    if (usageScanTimer) return;
    usageScanTimer = setTimeout(scanUsagePageAndCalibrate, delayMs || 350);
  }

  function syncUsagePageObserver() {
    const onUsage = isUsagePagePath(location.pathname);
    if (!onUsage) {
      if (usageDomObserver) {
        usageDomObserver.disconnect();
        usageDomObserver = null;
      }
      if (usageScanTimer) {
        clearTimeout(usageScanTimer);
        usageScanTimer = null;
      }
      lastUsageFingerprint = null;
      return;
    }

    scheduleUsageDomScan(250);
    if (!usageDomObserver && document.body && typeof MutationObserver === "function") {
      usageDomObserver = new MutationObserver((mutations) => {
        for (let i = 0; i < mutations.length; i++) {
          const target = mutations[i].target;
          if (target && target.id === HOST_ID) continue;
          if (target && hostEl && hostEl.contains && hostEl.contains(target)) continue;
          scheduleUsageDomScan(500);
          return;
        }
      });
      usageDomObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }
  }

  function checkRouteChange() {
    const nextPath = location.pathname;
    const nextAuth = getAuthIndex();
    if (nextAuth !== lastObservedAuth) {
      lastObservedAuth = nextAuth;
      lastObservedPath = nextPath;
      clearPostReplyTimers();
      activePostReplyCycle = null;
      abortActiveUsageFetch("account_changed");
      currentQuota = null;
      lastError = null;
      localBackoffUntil = 0;
      lastUsageFetchStartedAt = 0;
      lastExpiryFetchAt = 0;
      lastUsageFingerprint = null;
      syncUsagePageObserver();
      loadInitialState();
      requestQuotaFromBridge({ reason: "boot" });
      return;
    }
    if (nextPath !== lastObservedPath) {
      lastObservedPath = nextPath;
      lastUsageFingerprint = null;
      syncUsagePageObserver();
    }
  }

  // ---- Theme detection & zero-overhead observer ---------------------------
  function checkElementThemeMarkers(elem) {
    if (!elem) return null;
    const dataTheme = (elem.getAttribute("data-theme") || "").toLowerCase();
    const dataScheme = (elem.getAttribute("data-color-scheme") || "").toLowerCase();
    const themeAttr = (elem.getAttribute("theme") || "").toLowerCase();
    if (dataTheme === "dark" || dataScheme === "dark" || themeAttr === "dark") {
      return "dark";
    }
    if (dataTheme === "light" || dataScheme === "light" || themeAttr === "light") {
      return "light";
    }

    const cls = typeof elem.className === "string" ? elem.className : "";
    if (/(?:^|\s)(?:dark-theme|dark_theme|theme-dark)(?:\s|$)/i.test(cls)) {
      return "dark";
    }
    if (/(?:^|\s)(?:light-theme|light_theme|theme-light)(?:\s|$)/i.test(cls)) {
      return "light";
    }
    return null;
  }

  function detectColorSchemeStyle(elem) {
    if (!elem) return null;
    try {
      const cs = (window.getComputedStyle(elem).colorScheme || "")
        .trim()
        .toLowerCase();
      if (cs === "dark" || cs === "only dark") return "dark";
      if (cs === "light" || cs === "only light") return "light";
    } catch (_) {}
    return null;
  }

  function parseRgbaColor(colorStr) {
    if (!colorStr || typeof colorStr !== "string") return null;
    const m = colorStr.match(
      /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i
    );
    if (!m) return null;
    const r = Number(m[1]);
    const g = Number(m[2]);
    const b = Number(m[3]);
    const a = m[4] !== undefined ? Number(m[4]) : 1;
    if (
      !Number.isFinite(r) ||
      !Number.isFinite(g) ||
      !Number.isFinite(b) ||
      !Number.isFinite(a)
    ) {
      return null;
    }
    return { r, g, b, a };
  }

  function detectLuminanceTheme(elem) {
    if (!elem) return null;
    try {
      const bg = window.getComputedStyle(elem).backgroundColor;
      const rgba = parseRgbaColor(bg);
      if (rgba && rgba.a > 0.1) {
        const lum = 0.299 * rgba.r + 0.587 * rgba.g + 0.114 * rgba.b;
        return lum < 128 ? "dark" : "light";
      }
    } catch (_) {}
    return null;
  }

  function detectGeminiTheme() {
    const bodyMarker = checkElementThemeMarkers(document.body);
    if (bodyMarker) return bodyMarker;

    const htmlMarker = checkElementThemeMarkers(document.documentElement);
    if (htmlMarker) return htmlMarker;

    const bodyColorScheme = detectColorSchemeStyle(document.body);
    if (bodyColorScheme) return bodyColorScheme;

    const htmlColorScheme = detectColorSchemeStyle(document.documentElement);
    if (htmlColorScheme) return htmlColorScheme;

    const bodyLumTheme = detectLuminanceTheme(document.body);
    if (bodyLumTheme) return bodyLumTheme;

    const htmlLumTheme = detectLuminanceTheme(document.documentElement);
    if (htmlLumTheme) return htmlLumTheme;

    try {
      if (
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
      ) {
        return "dark";
      }
    } catch (_) {}
    return "light";
  }

  function applyThemeNow() {
    themeRafPending = false;
    if (!wrapperEl) return;
    const next = detectGeminiTheme();
    if (next !== currentTheme) {
      currentTheme = next;
      wrapperEl.setAttribute("data-theme", next);
    }
  }

  function scheduleThemeSync() {
    if (themeRafPending) return;
    themeRafPending = true;
    requestAnimationFrame(applyThemeNow);
  }

  function ensureThemeObservers() {
    const observerOpts = {
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-theme",
        "data-color-scheme",
        "theme"
      ],
      subtree: false
    };

    if (!themeObserver) {
      if (typeof MutationObserver === "function") {
        themeObserver = new MutationObserver(scheduleThemeSync);
        if (document.documentElement) {
          themeObserver.observe(document.documentElement, observerOpts);
        }
      }
      try {
        if (window.matchMedia) {
          const mq = window.matchMedia("(prefers-color-scheme: dark)");
          if (mq.addEventListener) {
            mq.addEventListener("change", scheduleThemeSync);
          }
        }
      } catch (_) {}
    }

    if (themeObserver && document.body && observedBodyEl !== document.body) {
      observedBodyEl = document.body;
      themeObserver.observe(document.body, observerOpts);
    }
  }

  // ---- UI Localization (Simplified Chinese & Natural English) -------------
  const UI_STRINGS = {
    zh: {
      containerLang: "zh-CN",
      openUsageAria: "查看 Gemini 实时用量额度",
      usageCaption: "用量",
      refreshUsageTitle: "立即刷新实时额度",
      refreshUsageAria: "立即刷新实时额度",
      modelTitle: "Gemini 模型",
      weeklyLimitTitle: "每周限额",
      shortLimitTitle: "5 小时限额",
      pctUnknown: "--% 可用",
      pctZero: "0% 可用",
      pctLeft: (pct) => pct + "% 可用",
      updatedJustNow: "刚刚更新",
      updatedSecAgo: (n) => n + " 秒前更新",
      updatedMinAgo: (n) => n + " 分钟前更新",
      updatedHourAgo: (n) => n + " 小时前更新",
      syncedJustNow: "刚刚同步",
      syncedSecAgo: (n) => n + " 秒前同步",
      syncedMinAgo: (n) => n + " 分钟前同步",
      syncedHourAgo: (n) => n + " 小时前同步",
      compactJustNow: "刚刚",
      compactSecAgo: (n) => n + " 秒前",
      compactMinAgo: (n) => n + " 分钟前",
      compactHourAgo: (n) => n + " 小时前",
      statusSyncing: "正在同步…",
      statusDisconnected: "扩展已断开，请刷新本页",
      statusSignedOutCached: "请先登录 · 显示上次数据",
      statusSignedOut: "请先登录 Gemini",
      statusRuntimeTimeout: "后台超时 · 稍后重试",
      statusRuntimeTimeoutTitle: "后台超时 · 稍后重试",
      statusRuntimeError: "后台异常 · 稍后重试",
      statusRuntimeErrorTitle: "后台异常 · 稍后重试",
      statusRateLimitedCached: "请求受限 · 显示上次数据",
      statusRateLimited: "请求受限 · 稍后重试",
      statusUnclassifiedCached: "未识别新数据 · 显示上次数据",
      statusUnclassified: "暂未识别额度",
      statusSyncFailedCached: "同步失败 · 显示上次数据",
      statusSyncFailed: "同步失败",
      statusExpired: "额度已到期 · 待同步",
      statusLegacy: "旧缓存待确认",
      statusWaiting: "等待同步…",
      statusPartialAge: (age) => "部分更新 · " + age,
      statusPartialStale: "部分更新 · 含上次数据",
      rowDisconnected: "扩展已断开，请刷新本页",
      rowSignedOut: "请先登录 Gemini",
      rowSyncingLive: "正在同步实时额度…",
      rowNoDataYet: "暂未获取到额度数据",
      rowNoWindowData: "暂无该项额度数据",
      rowWaitingData: "等待额度数据…",
      rowResettingSyncing: "即将重置 · 正在同步…",
      rowResetReachedPending: "重置时间已到 · 待同步",
      rowResettingWaiting: "即将重置 · 等待刷新",
      rowLegacyOpenUsage: "旧缓存待确认 · 请打开用量页",
      rowLegacyPending: "待确认最新额度",
      resetDaysHours: (d, h) =>
        h > 0 ? d + " 天 " + h + " 小时后重置" : d + " 天后重置",
      resetHoursMinutes: (h, m) =>
        m > 0 ? h + " 小时 " + m + " 分钟后重置" : h + " 小时后重置",
      resetMinutes: (m) => m + " 分钟后重置",
      resetUnavailable: "未提供重置时间",
      appendLastKnown: (base) => base + " · 上次数据"
    },
    en: {
      containerLang: "en",
      openUsageAria: "Open Gemini usage",
      usageCaption: "Usage",
      refreshUsageTitle: "Refresh usage",
      refreshUsageAria: "Refresh usage",
      modelTitle: "Gemini models",
      weeklyLimitTitle: "Weekly limit",
      shortLimitTitle: "5-hour limit",
      pctUnknown: "--% left",
      pctZero: "0% left",
      pctLeft: (pct) => pct + "% left",
      updatedJustNow: "Updated just now",
      updatedSecAgo: (n) => "Updated " + n + "s ago",
      updatedMinAgo: (n) => "Updated " + n + "m ago",
      updatedHourAgo: (n) => "Updated " + n + "h ago",
      syncedJustNow: "Synced just now",
      syncedSecAgo: (n) => "Synced " + n + "s ago",
      syncedMinAgo: (n) => "Synced " + n + "m ago",
      syncedHourAgo: (n) => "Synced " + n + "h ago",
      compactJustNow: "just now",
      compactSecAgo: (n) => n + "s ago",
      compactMinAgo: (n) => n + "m ago",
      compactHourAgo: (n) => n + "h ago",
      statusSyncing: "Syncing…",
      statusDisconnected: "Disconnected · Reload tab",
      statusSignedOutCached: "Sign in · Last known",
      statusSignedOut: "Sign in to Gemini",
      statusRuntimeTimeout: "Timed out · Retry",
      statusRuntimeTimeoutTitle: "Background timed out · Try again later",
      statusRuntimeError: "Sync error · Retry",
      statusRuntimeErrorTitle: "Background error · Try again later",
      statusRateLimitedCached: "Rate limited · Last known",
      statusRateLimited: "Rate limited · Retry",
      statusUnclassifiedCached: "Unrecognized · Last known",
      statusUnclassified: "Usage unrecognized",
      statusSyncFailedCached: "Sync failed · Last known",
      statusSyncFailed: "Sync failed",
      statusExpired: "Reset reached · Pending",
      statusLegacy: "Cached · Pending",
      statusWaiting: "Waiting to sync…",
      statusPartialAge: (age) => "Partial sync · " + age,
      statusPartialStale: "Partial sync · Last known",
      rowDisconnected: "Disconnected · Reload tab",
      rowSignedOut: "Sign in to Gemini",
      rowSyncingLive: "Syncing live usage…",
      rowNoDataYet: "Usage data unavailable",
      rowNoWindowData: "No data for this limit",
      rowWaitingData: "Waiting for usage…",
      rowResettingSyncing: "Resetting · Syncing…",
      rowResetReachedPending: "Reset reached · Pending",
      rowResettingWaiting: "Resetting · Waiting",
      rowLegacyOpenUsage: "Cached · Open usage page",
      rowLegacyPending: "Pending live check",
      resetDaysHours: (d, h) =>
        h > 0 ? "Resets in " + d + "d " + h + "h" : "Resets in " + d + "d",
      resetHoursMinutes: (h, m) =>
        m > 0 ? "Resets in " + h + "h " + m + "m" : "Resets in " + h + "h",
      resetMinutes: (m) => "Resets in " + m + "m",
      resetUnavailable: "Reset time unavailable",
      appendLastKnown: (base) => base + " · Last known"
    }
  };

  function getRootLanguageTag() {
    const root =
      typeof document !== "undefined" && document
        ? document.documentElement
        : null;
    if (!root) return "";
    if (typeof root.lang === "string" && root.lang.trim()) {
      return root.lang;
    }
    if (typeof root.getAttribute === "function") {
      const attr = root.getAttribute("lang");
      if (typeof attr === "string" && attr.trim()) {
        return attr;
      }
    }
    return "";
  }

  function resolveLocaleFromTag(rawTag) {
    if (typeof rawTag !== "string") return null;
    const normalized = rawTag.trim().replace(/_/g, "-").toLowerCase();
    if (!normalized) return null;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test(normalized)) return null;
    const primary = normalized.split("-")[0];
    if (primary === "und" || primary === "zxx" || primary === "mul") {
      return null;
    }
    return primary === "zh" ? "zh" : "en";
  }

  function detectUiLocale() {
    const pageLocale = resolveLocaleFromTag(getRootLanguageTag());
    if (pageLocale) return pageLocale;

    let navLang = "";
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator &&
        typeof navigator.language === "string"
      ) {
        navLang = navigator.language;
      }
    } catch (_) {}
    const navLocale = resolveLocaleFromTag(navLang);
    if (navLocale) return navLocale;

    return "zh";
  }

  function getUiStrings() {
    return UI_STRINGS[currentLocale] || UI_STRINGS.zh;
  }

  function applyStaticLocaleTexts() {
    const t = getUiStrings();
    if (wrapperEl) {
      wrapperEl.setAttribute("lang", t.containerLang);
    }
    if (ballBtn) {
      ballBtn.setAttribute("aria-label", t.openUsageAria);
    }
    if (captionEl) {
      captionEl.textContent = t.usageCaption;
    }
    if (refreshBtnEl) {
      refreshBtnEl.title = t.refreshUsageTitle;
      refreshBtnEl.setAttribute("aria-label", t.refreshUsageAria);
    }
    if (modelTitleEl) {
      modelTitleEl.textContent = t.modelTitle;
    }
    if (weeklyTitleEl) {
      weeklyTitleEl.textContent = t.weeklyLimitTitle;
    }
    if (shortTitleEl) {
      shortTitleEl.textContent = t.shortLimitTitle;
    }
  }

  function syncUiLocale(shouldRender) {
    const next = detectUiLocale();
    const changed = next !== currentLocale;
    currentLocale = next;
    if (changed || !localeAppliedToWidget) {
      if (wrapperEl) {
        applyStaticLocaleTexts();
        localeAppliedToWidget = true;
      }
      if (changed && shouldRender && wrapperEl) {
        renderUI();
      }
    }
    return changed;
  }

  function ensureLocaleObserver() {
    if (typeof MutationObserver !== "function") return;
    const root =
      typeof document !== "undefined" && document
        ? document.documentElement
        : null;
    if (!root) return;
    if (localeObserver && observedLangEl === root) return;
    if (localeObserver) {
      try {
        localeObserver.disconnect();
      } catch (_) {}
    }
    observedLangEl = root;
    localeObserver = new MutationObserver(() => {
      syncUiLocale(true);
    });
    localeObserver.observe(root, {
      attributes: true,
      attributeFilter: ["lang"],
      subtree: false
    });
  }

  // ---- Formatting & Status helpers ----------------------------------------
  function formatRelativeUpdated(ts, nowMs) {
    const t = getUiStrings();
    const diffMs = Math.max(0, nowMs - Number(ts));
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 15) return t.updatedJustNow;
    if (diffSec < 60) return t.updatedSecAgo(diffSec);
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return t.updatedMinAgo(diffMin);
    const diffHour = Math.floor(diffMin / 60);
    return t.updatedHourAgo(diffHour);
  }

  function formatRelativeSynced(ts, nowMs) {
    const t = getUiStrings();
    const diffMs = Math.max(0, nowMs - Number(ts));
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 15) return t.syncedJustNow;
    if (diffSec < 60) return t.syncedSecAgo(diffSec);
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return t.syncedMinAgo(diffMin);
    const diffHour = Math.floor(diffMin / 60);
    return t.syncedHourAgo(diffHour);
  }

  function formatCompactAge(ts, nowMs) {
    const t = getUiStrings();
    const diffMs = Math.max(0, nowMs - Number(ts));
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 15) return t.compactJustNow;
    if (diffSec < 60) return t.compactSecAgo(diffSec);
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return t.compactMinAgo(diffMin);
    const diffHour = Math.floor(diffMin / 60);
    return t.compactHourAgo(diffHour);
  }

  function getQuotaLastSyncedAt(quota) {
    if (!quota || typeof quota !== "object") return 0;
    if (Number(quota.authuser || 0) !== getAuthIndex()) return 0;
    const ts = parseStrictFiniteNumber(quota.lastSyncedAt);
    return ts !== null && ts > 0 ? ts : 0;
  }

  function getQuotaConfirmedScope(quota) {
    if (!quota || typeof quota !== "object") return null;
    if (Number(quota.authuser || 0) !== getAuthIndex()) return null;
    return typeof quota.lastConfirmedScope === "string"
      ? quota.lastConfirmedScope
      : null;
  }

  function formatSyncStatus(nowMs, shortInfo, weeklyInfo) {
    const t = getUiStrings();
    const activeList = [];
    if (shortInfo.status === "active") activeList.push(shortInfo);
    if (weeklyInfo.status === "active") activeList.push(weeklyInfo);
    const hasDisplayable = activeList.length > 0;

    if (isFetching) {
      return { text: t.statusSyncing, isWarn: false };
    }

    if (lastError === "context_invalidated") {
      return { text: t.statusDisconnected, isWarn: true };
    }

    if (lastError === "signed_out") {
      return hasDisplayable
        ? { text: t.statusSignedOutCached, isWarn: false }
        : { text: t.statusSignedOut, isWarn: true };
    }

    if (lastError !== null) {
      if (lastError === "runtime_timeout") {
        return {
          text: t.statusRuntimeTimeout,
          title: t.statusRuntimeTimeoutTitle,
          isWarn: !hasDisplayable
        };
      }
      if (lastError === "runtime_error") {
        return {
          text: t.statusRuntimeError,
          title: t.statusRuntimeErrorTitle,
          isWarn: !hasDisplayable
        };
      }
      if (lastError === "rate_limited") {
        return hasDisplayable
          ? { text: t.statusRateLimitedCached, isWarn: false }
          : { text: t.statusRateLimited, isWarn: true };
      }
      if (lastError === "unclassified_quota") {
        return hasDisplayable
          ? { text: t.statusUnclassifiedCached, isWarn: false }
          : { text: t.statusUnclassified, isWarn: true };
      }
      return hasDisplayable
        ? { text: t.statusSyncFailedCached, isWarn: false }
        : { text: t.statusSyncFailed, isWarn: true };
    }

    if (activeList.length === 0) {
      if (shortInfo.status === "expired" || weeklyInfo.status === "expired") {
        return { text: t.statusExpired, isWarn: false };
      }
      if (shortInfo.status === "legacy" || weeklyInfo.status === "legacy") {
        return { text: t.statusLegacy, isWarn: false };
      }
      return { text: t.statusWaiting, isWarn: false };
    }

    if (activeList.length === 1) {
      return {
        text: t.statusPartialAge(formatCompactAge(activeList[0].dataTs, nowMs)),
        isWarn: false
      };
    }

    const obsDiff = Math.abs(shortInfo.obsTs - weeklyInfo.obsTs);
    const confirmedScope = getQuotaConfirmedScope(currentQuota);
    if (
      obsDiff > PARTIAL_DIVERGENCE_MS ||
      confirmedScope === "short_only" ||
      confirmedScope === "weekly_only"
    ) {
      return {
        text: t.statusPartialStale,
        isWarn: false
      };
    }

    const lastSyncedAt = getQuotaLastSyncedAt(currentQuota);
    if (lastSyncedAt > 0) {
      return {
        text: formatRelativeSynced(lastSyncedAt, nowMs),
        isWarn: false
      };
    }

    const dataDiff = Math.abs(shortInfo.dataTs - weeklyInfo.dataTs);
    const displayTs =
      dataDiff > PARTIAL_DIVERGENCE_MS
        ? Math.max(shortInfo.dataTs, weeklyInfo.dataTs)
        : Math.min(shortInfo.dataTs, weeklyInfo.dataTs);
    return { text: formatRelativeUpdated(displayTs, nowMs), isWarn: false };
  }

  function formatResetCountdown(info, nowMs, kind, hasAnyDisplayable, isOlderThanSibling) {
    const t = getUiStrings();
    if (info.status === "missing") {
      if (lastError === "context_invalidated") return t.rowDisconnected;
      if (lastError === "signed_out") return t.rowSignedOut;
      if (isFetching) return t.rowSyncingLive;
      if (lastError !== null && !hasAnyDisplayable) {
        return t.rowNoDataYet;
      }
      if (hasAnyDisplayable) {
        return t.rowNoWindowData;
      }
      return t.rowWaitingData;
    }

    if (info.status === "expired") {
      if (isFetching) return t.rowResettingSyncing;
      if (lastError !== null) return t.rowResetReachedPending;
      return t.rowResettingWaiting;
    }

    if (info.status === "legacy") {
      if (lastError === "context_invalidated") return t.rowDisconnected;
      if (lastError === "signed_out") return t.rowSignedOut;
      if (isFetching) return t.rowSyncingLive;
      if (lastError !== null) return t.rowLegacyOpenUsage;
      return t.rowLegacyPending;
    }

    const win = info.win;
    let baseText = "";
    if (win.resetsAt !== null) {
      const diffMs = Math.max(0, win.resetsAt - nowMs);
      const totalMinutes = Math.max(1, Math.floor(diffMs / 60000));
      const days = Math.floor(totalMinutes / (24 * 60));
      const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
      const minutes = totalMinutes % 60;

      if (days >= 1) {
        baseText = t.resetDaysHours(days, hours);
      } else if (hours >= 1) {
        baseText = t.resetHoursMinutes(hours, minutes);
      } else {
        baseText = t.resetMinutes(minutes);
      }
    } else if (win.resetsAtText) {
      baseText = win.resetsAtText;
    } else {
      baseText = t.resetUnavailable;
    }

    if (lastError !== null || isOlderThanSibling) {
      return t.appendLastKnown(baseText);
    }
    return baseText;
  }

  function maybeTriggerExpiryRefetch(nowMs) {
    if (!currentQuota || isFetching || activeUsageFetch) return false;
    if (document.visibilityState !== "visible") return false;
    if (localBackoffUntil > nowMs) return false;
    const shortExpired = isWindowExpired(currentQuota.short, nowMs);
    const weeklyExpired = isWindowExpired(currentQuota.weekly, nowMs);
    if (!shortExpired && !weeklyExpired) return false;
    if (nowMs - lastExpiryFetchAt < EXPIRY_REFETCH_COOLDOWN_MS) return false;
    lastExpiryFetchAt = nowMs;
    return requestQuotaFromBridge({ reason: "expiry" });
  }

  function maybeTriggerHoverRefetch(nowMs) {
    if (isDragging) return false;
    if (document.visibilityState !== "visible") return false;
    if (activeUsageFetch || isFetching) return false;
    if (localBackoffUntil > nowMs) return false;
    return requestQuotaFromBridge({ reason: "hover" });
  }

  // ---- Communication with MAIN-world bridge & Background ------------------
  function postToBridge(type, payload) {
    try {
      window.postMessage(
        Object.assign({ source: SRC_ISO, type }, payload || {}),
        location.origin
      );
    } catch (_) {}
  }

  function getQuotaObservedAt(quota) {
    if (!quota || typeof quota !== "object") return 0;
    const obs = Number(quota.observedAt || 0);
    const fetched = Number(quota.fetchedAt || 0);
    const shortObs = quota.short
      ? Number(quota.short.observedAt || quota.short.updatedAt || 0)
      : 0;
    const weeklyObs = quota.weekly
      ? Number(quota.weekly.observedAt || quota.weekly.updatedAt || 0)
      : 0;
    return Math.max(
      Number.isFinite(obs) ? obs : 0,
      Number.isFinite(fetched) ? fetched : 0,
      Number.isFinite(shortObs) ? shortObs : 0,
      Number.isFinite(weeklyObs) ? weeklyObs : 0
    );
  }

  function isQuotaNotOlderThanCurrent(nextQuota) {
    if (!nextQuota) return false;
    const curObs = getQuotaObservedAt(currentQuota);
    const nextObs = getQuotaObservedAt(nextQuota);
    return nextObs === 0 || nextObs >= curObs;
  }

  function isSentBeforeCurrentQuota(sentAt) {
    const s = Number(sentAt);
    if (!Number.isFinite(s) || s <= 0) return false;
    const curObs = getQuotaObservedAt(currentQuota);
    return curObs > 0 && s < curObs;
  }

  function reportErrorToBackground(errorCode, sentAt, authuser, extra) {
    const targetAuth = authuser !== undefined ? Number(authuser) : getAuthIndex();
    if (targetAuth !== getAuthIndex()) return;

    const validSentAt =
      typeof sentAt === "number" && Number.isFinite(sentAt) && sentAt > 0
        ? sentAt
        : null;
    const reqId = extra && extra.reqId ? extra.reqId : null;
    const leaseToken = extra && extra.leaseToken ? extra.leaseToken : null;
    const retryAfterMs =
      extra && typeof extra.retryAfterMs === "number" && Number.isFinite(extra.retryAfterMs)
        ? extra.retryAfterMs
        : null;

    if (validSentAt !== null && isSentBeforeCurrentQuota(validSentAt)) {
      if (reqId || leaseToken) {
        safeSendMessage({
          type: "release_usage_fetch",
          authuser: targetAuth,
          reqId,
          leaseToken
        });
      }
      renderUI();
      return;
    }

    renderUI();

    safeSendMessage(
      {
        type: "quota_error",
        error: errorCode,
        sentAt: validSentAt,
        authuser: targetAuth,
        reqId,
        leaseToken,
        retryAfterMs
      },
      (res, err) => {
        if (targetAuth !== getAuthIndex()) return;

        if (err) {
          if (err.code === "context_invalidated") {
            lastError = "context_invalidated";
          } else if (
            !isFetching &&
            (validSentAt === null || !isSentBeforeCurrentQuota(validSentAt))
          ) {
            lastError = errorCode;
          }
          renderUI();
          return;
        }

        if (res && res.backoffMs > 0) {
          localBackoffUntil = Math.max(localBackoffUntil, Date.now() + res.backoffMs);
        }

        if (res && res.ignored) {
          if (
            res.quota &&
            getQuotaObservedAt(res.quota) > getQuotaObservedAt(currentQuota)
          ) {
            currentQuota = res.quota;
            if (!res.quota.error) {
              lastError = null;
            }
          }
          renderUI();
          return;
        }

        if (validSentAt !== null && isSentBeforeCurrentQuota(validSentAt)) {
          renderUI();
          return;
        }

        if (res && res.quota && isQuotaNotOlderThanCurrent(res.quota)) {
          currentQuota = res.quota;
        }
        if (!isFetching) {
          lastError = errorCode;
        }
        renderUI();
      }
    );
  }

  function makeFetchError(code, retryAfterMs) {
    const err = new Error(code);
    err.code = code;
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      err.retryAfterMs = retryAfterMs;
    }
    return err;
  }

  function parseRetryAfterMs(headers) {
    if (!headers || typeof headers.get !== "function") return null;
    const raw = headers.get("retry-after");
    if (!raw) return null;
    const sec = parseStrictFiniteNumber(raw);
    if (sec !== null && sec > 0) {
      return Math.round(sec * 1000);
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
      const diff = dateMs - Date.now();
      return diff > 0 ? diff : null;
    }
    return null;
  }

  function validateUsageResponseUrl(resUrl, expectedAuth) {
    if (typeof resUrl !== "string" || !resUrl.trim()) {
      throw makeFetchError("unverified_usage_url");
    }
    let finalUrl;
    try {
      finalUrl = new URL(resUrl);
    } catch (_) {
      throw makeFetchError("unverified_usage_url");
    }

    if (/accounts\.google\.com/i.test(finalUrl.hostname)) {
      throw makeFetchError("signed_out");
    }

    if (finalUrl.origin !== "https://gemini.google.com") {
      throw makeFetchError("unexpected_redirect");
    }

    const pathname = finalUrl.pathname || "";
    let pathAuth = null;
    if (/^\/usage\/?$/i.test(pathname)) {
      pathAuth = 0;
    } else {
      const accountMatch = pathname.match(/^\/u\/(\d+)\/usage\/?$/i);
      if (accountMatch) {
        pathAuth = Number(accountMatch[1]);
      }
    }

    if (pathAuth === null || !Number.isInteger(pathAuth)) {
      throw makeFetchError("unexpected_usage_path");
    }

    if (pathAuth !== expectedAuth) {
      throw makeFetchError("account_mismatch");
    }

    if (finalUrl.searchParams) {
      finalUrl.searchParams.forEach((value, key) => {
        if (String(key || "").toLowerCase() !== "authuser") return;
        const trimmed = String(value || "").trim();
        if (!trimmed) return;
        if (!/^\d+$/.test(trimmed) || Number(trimmed) !== expectedAuth) {
          throw makeFetchError("account_mismatch");
        }
      });
    }
  }

  function syncIsFetching() {
    isFetching =
      Boolean(activeUsageFetch && activeUsageFetch.fetching) ||
      pendingRequests.size > 0;
  }

  function abortActiveUsageFetch(reason) {
    const state = activeUsageFetch;
    if (!state) return;
    activeUsageFetch = null;
    state.settled = true;
    state.fetching = false;
    state.abortedReason = reason || "aborted";
    if (typeof state.cancelMessage === "function") {
      const cancelMsg = state.cancelMessage;
      state.cancelMessage = null;
      try {
        cancelMsg();
      } catch (_) {}
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.controller && typeof state.controller.abort === "function") {
      try {
        state.controller.abort();
      } catch (_) {}
    }
    if (state.leaseToken) {
      safeSendMessage({
        type: "release_usage_fetch",
        authuser: state.authuser,
        reqId: state.id,
        leaseToken: state.leaseToken
      });
    }
    syncIsFetching();
  }

  function executeUsagePageFetch(fetchState, usageUrl) {
    if (fetchState.settled || activeUsageFetch !== fetchState) return;
    if (fetchState.authuser !== getAuthIndex()) {
      abortActiveUsageFetch("account_changed");
      renderUI();
      return;
    }

    // Strict same-origin & account-path check before issuing GET
    try {
      validateUsageResponseUrl(usageUrl, fetchState.authuser);
    } catch (_) {
      fetchState.settled = true;
      fetchState.fetching = false;
      activeUsageFetch = null;
      syncIsFetching();
      reportErrorToBackground("invalid_usage_url", fetchState.sentAt, fetchState.authuser, {
        reqId: fetchState.id,
        leaseToken: fetchState.leaseToken
      });
      return;
    }

    fetchState.timer = setTimeout(() => {
      if (fetchState.settled || activeUsageFetch !== fetchState) return;
      fetchState.timer = null;
      fetchState.settled = true;
      fetchState.fetching = false;
      fetchState.abortedReason = "timeout";
      activeUsageFetch = null;
      syncIsFetching();
      if (fetchState.controller && typeof fetchState.controller.abort === "function") {
        try {
          fetchState.controller.abort();
        } catch (_) {}
      }
      if (fetchState.authuser === getAuthIndex()) {
        reportErrorToBackground("timeout", fetchState.sentAt, fetchState.authuser, {
          reqId: fetchState.id,
          leaseToken: fetchState.leaseToken
        });
      } else {
        safeSendMessage({
          type: "release_usage_fetch",
          authuser: fetchState.authuser,
          reqId: fetchState.id,
          leaseToken: fetchState.leaseToken
        });
        renderUI();
      }
    }, FETCH_TIMEOUT_MS);

    lastUsageFetchStartedAt = Date.now();

    const fetchInit = {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      redirect: "follow",
      headers: {
        accept: "text/html,application/xhtml+xml"
      }
    };
    if (fetchState.controller && fetchState.controller.signal) {
      fetchInit.signal = fetchState.controller.signal;
    }

    const fetchFn =
      typeof window !== "undefined" && typeof window.fetch === "function"
        ? window.fetch.bind(window)
        : typeof fetch === "function"
          ? fetch
          : null;

    if (!fetchFn) {
      if (fetchState.timer) {
        clearTimeout(fetchState.timer);
        fetchState.timer = null;
      }
      fetchState.settled = true;
      fetchState.fetching = false;
      activeUsageFetch = null;
      syncIsFetching();
      reportErrorToBackground("fetch_unavailable", fetchState.sentAt, fetchState.authuser, {
        reqId: fetchState.id,
        leaseToken: fetchState.leaseToken
      });
      return;
    }

    fetchFn(usageUrl, fetchInit)
      .then((res) => {
        if (fetchState.settled || activeUsageFetch !== fetchState) return null;
        if (fetchState.authuser !== getAuthIndex()) {
          abortActiveUsageFetch("account_changed");
          renderUI();
          return null;
        }

        if (res.url && /accounts\.google\.com/i.test(res.url)) {
          throw makeFetchError("signed_out");
        }
        if (res.status === 401 || res.status === 403) {
          throw makeFetchError("signed_out");
        }
        if (res.status === 429) {
          throw makeFetchError("rate_limited", parseRetryAfterMs(res.headers));
        }
        if (!res.ok) {
          throw makeFetchError("http_" + res.status);
        }

        // Verify final URL origin, exact /usage or /u/<N>/usage path, account index,
        // and absence of conflicting authuser parameters BEFORE parsing response body.
        validateUsageResponseUrl(res.url, fetchState.authuser);

        const contentType =
          res.headers && typeof res.headers.get === "function"
            ? res.headers.get("content-type") || ""
            : "";
        if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) {
          throw makeFetchError("invalid_document_type");
        }

        return res.text();
      })
      .then((htmlText) => {
        if (htmlText === null || htmlText === undefined) return;
        if (fetchState.timer) {
          clearTimeout(fetchState.timer);
          fetchState.timer = null;
        }
        if (fetchState.settled || activeUsageFetch !== fetchState) return;
        if (fetchState.authuser !== getAuthIndex()) {
          abortActiveUsageFetch("account_changed");
          renderUI();
          return;
        }

        const parsed = extractUsageFromPreloadHtml(htmlText, Date.now());
        if (!parsed.short && !parsed.weekly) {
          throw makeFetchError(
            parsed.conflict ? "conflicting_usage_preload" : "no_usage_preload"
          );
        }

        forwardUsageCalibration(
          {
            source: "usage_api",
            fetchVerified: true,
            authuser: fetchState.authuser,
            authPrefix: fetchState.authPrefix,
            sentAt: fetchState.sentAt,
            reqId: fetchState.id,
            leaseToken: fetchState.leaseToken,
            postReplyCycleId: fetchState.postReplyCycleId,
            observedAt: parsed.observedAt,
            serverDataUpdatedAt: parsed.serverDataUpdatedAt,
            short: parsed.short,
            weekly: parsed.weekly
          },
          fetchState
        );
      })
      .catch((err) => {
        if (fetchState.timer) {
          clearTimeout(fetchState.timer);
          fetchState.timer = null;
        }
        if (fetchState.settled || activeUsageFetch !== fetchState) return;
        fetchState.settled = true;
        fetchState.fetching = false;
        activeUsageFetch = null;
        syncIsFetching();

        if (fetchState.authuser !== getAuthIndex()) {
          safeSendMessage({
            type: "release_usage_fetch",
            authuser: fetchState.authuser,
            reqId: fetchState.id,
            leaseToken: fetchState.leaseToken
          });
          renderUI();
          return;
        }

        const errCode =
          err && err.code
            ? err.code
            : err && err.name === "AbortError"
              ? "timeout"
              : "network_error";
        const retryAfterMs =
          err && typeof err.retryAfterMs === "number" ? err.retryAfterMs : null;

        reportErrorToBackground(errCode, fetchState.sentAt, fetchState.authuser, {
          reqId: fetchState.id,
          leaseToken: fetchState.leaseToken,
          retryAfterMs
        });
      });
  }

  function requestQuotaFromBridge(options) {
    const opts = options && typeof options === "object" ? options : {};
    const reason = String(opts.reason || "poll");
    const force = Boolean(opts.force);
    const postReplyCycleId =
      opts.postReplyCycleId !== undefined ? opts.postReplyCycleId : null;
    const nowMs = Date.now();
    const authuser = getAuthIndex();
    const authPrefix = getAuthPrefix();
    const usageUrl = getUsagePageUrl();

    if (activeUsageFetch) {
      if (!force) return false;
      abortActiveUsageFetch("superseded");
    }

    if (!force) {
      if (localBackoffUntil > nowMs) return false;
      if (
        reason === "post_reply" &&
        lastUsageFetchStartedAt > 0 &&
        nowMs - lastUsageFetchStartedAt < POST_REPLY_LOCAL_DEDUP_MS
      ) {
        return false;
      }
    } else {
      localBackoffUntil = 0;
    }

    const isManual = reason === "manual";
    const reqId = "usage_" + INSTANCE_ID + "_" + ++reqCounter + "_" + nowMs;
    const sentAt = nowMs;

    const fetchState = {
      id: reqId,
      leaseToken: null,
      fetching: isManual,
      sentAt,
      authuser,
      authPrefix,
      postReplyCycleId,
      controller: typeof AbortController === "function" ? new AbortController() : null,
      timer: null,
      cancelMessage: null,
      abortedReason: null,
      settled: false
    };
    activeUsageFetch = fetchState;
    syncIsFetching();
    if (isManual) {
      renderUI();
    }

    function releaseGrantedLease(res) {
      if (res && res.allow === true) {
        const tok =
          typeof res.leaseToken === "string" && res.leaseToken
            ? res.leaseToken
            : fetchState.leaseToken || null;
        safeSendMessage({
          type: "release_usage_fetch",
          authuser,
          reqId: fetchState.id,
          leaseToken: tok
        });
      }
    }

    const cancelClaim = safeSendMessage(
      {
        type: "claim_usage_fetch",
        authuser,
        reqId,
        reason,
        force
      },
      (claimRes, claimErr) => {
        fetchState.cancelMessage = null;
        if (claimRes && claimRes.allow === true && typeof claimRes.leaseToken === "string" && claimRes.leaseToken) {
          fetchState.leaseToken = claimRes.leaseToken;
        }
        if (fetchState.settled || activeUsageFetch !== fetchState) {
          releaseGrantedLease(claimRes);
          return;
        }
        if (authuser !== getAuthIndex()) {
          abortActiveUsageFetch("account_changed");
          renderUI();
          return;
        }

        // 1. Explicit normal denial (in_flight / backoff / dedup recent) — not an error.
        if (!claimErr && claimRes && claimRes.ok === true && claimRes.allow === false) {
          const wasFetching = fetchState.fetching;
          fetchState.settled = true;
          fetchState.fetching = false;
          activeUsageFetch = null;
          syncIsFetching();
          let stateChanged = false;
          if (
            claimRes.quota &&
            Number(claimRes.quota.authuser || 0) === authuser &&
            isQuotaNotOlderThanCurrent(claimRes.quota)
          ) {
            if (getQuotaObservedAt(claimRes.quota) > getQuotaObservedAt(currentQuota)) {
              stateChanged = true;
            }
            currentQuota = claimRes.quota;
            if (!claimRes.quota.error && claimRes.reason !== "backoff") {
              if (lastError !== null) stateChanged = true;
              lastError = null;
            }
          }
          if (claimRes.reason === "backoff" && claimRes.retryAfterMs > 0) {
            localBackoffUntil = Math.max(
              localBackoffUntil,
              Date.now() + claimRes.retryAfterMs
            );
          }
          if (wasFetching || stateChanged) {
            renderUI();
          }
          return;
        }

        // 2. Explicit valid authorization — start same-origin GET.
        if (!claimErr && claimRes && claimRes.ok === true && claimRes.allow === true) {
          fetchState.fetching = true;
          syncIsFetching();
          renderUI();
          executeUsagePageFetch(fetchState, usageUrl);
          return;
        }

        // 3. Disconnect, timeout, runtime.lastError, channel closed, or invalid response.
        fetchState.settled = true;
        fetchState.fetching = false;
        activeUsageFetch = null;
        syncIsFetching();

        const errCode =
          claimErr && claimErr.code
            ? claimErr.code
            : claimRes && claimRes.ok === false
              ? claimRes.error || claimRes.reason || "runtime_error"
              : "runtime_error";

        if (errCode === "context_invalidated") {
          lastError = "context_invalidated";
        } else if (isManual || !isSentBeforeCurrentQuota(fetchState.sentAt)) {
          lastError = errCode;
        }
        renderUI();
      },
      {
        timeoutMs: RUNTIME_MESSAGE_TIMEOUT_MS,
        onLateResponse: (lateRes) => {
          releaseGrantedLease(lateRes);
        }
      }
    );

    if (!fetchState.settled && activeUsageFetch === fetchState) {
      fetchState.cancelMessage = cancelClaim;
    }
    return true;
  }

  function forwardRowsToBackground(rows, complete, source, authuser, authPrefix, sentAt) {
    const targetAuth = authuser !== undefined ? Number(authuser) : getAuthIndex();
    if (targetAuth !== getAuthIndex()) return;

    const validSentAt =
      typeof sentAt === "number" && Number.isFinite(sentAt) && sentAt > 0
        ? sentAt
        : null;

    safeSendMessage(
      {
        type: "quota_rows",
        rows,
        complete: Boolean(complete),
        source,
        sentAt: validSentAt,
        authuser: targetAuth,
        authPrefix: authPrefix !== undefined ? authPrefix : getAuthPrefix()
      },
      (res, err) => {
        if (targetAuth !== getAuthIndex()) return;

        if (err) {
          if (err.code === "context_invalidated") {
            lastError = "context_invalidated";
          }
          renderUI();
          return;
        }

        if (!res) {
          renderUI();
          return;
        }

        if (res.ignored) {
          if (
            res.quota &&
            getQuotaObservedAt(res.quota) > getQuotaObservedAt(currentQuota)
          ) {
            currentQuota = res.quota;
            if (!res.quota.error) {
              lastError = null;
            }
          }
          renderUI();
          return;
        }

        if (res.ok && res.quota) {
          if (isQuotaNotOlderThanCurrent(res.quota)) {
            currentQuota = res.quota;
            lastError = null;
          }
          renderUI();
          return;
        }

        if (
          res.reason === "empty_data" ||
          res.reason === "unclassified_quota" ||
          res.reason === "empty_quota"
        ) {
          if (validSentAt !== null && isSentBeforeCurrentQuota(validSentAt)) {
            renderUI();
            return;
          }
          if (res.quota && isQuotaNotOlderThanCurrent(res.quota)) {
            currentQuota = res.quota;
          }
          lastError = res.reason;
          renderUI();
          return;
        }

        renderUI();
      }
    );
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== SRC_MAIN) return;

    if (msg.authuser !== undefined && Number(msg.authuser) !== getAuthIndex()) {
      if (msg.type === "quota_result" && pendingRequests.has(msg.id)) {
        const dropped = pendingRequests.get(msg.id);
        clearTimeout(dropped.timer);
        pendingRequests.delete(msg.id);
        syncIsFetching();
        renderUI();
      }
      return;
    }

    if (msg.type === "bridge_ready") {
      if (msg.lastSniffed && Array.isArray(msg.lastSniffed.rows)) {
        forwardRowsToBackground(
          msg.lastSniffed.rows,
          false,
          "sniff_boot",
          msg.lastSniffed.authuser,
          msg.lastSniffed.authPrefix,
          msg.lastSniffed.at
        );
      }
      if (msg.lastStructuredUsage) {
        forwardUsageCalibration(msg.lastStructuredUsage);
      }
      return;
    }

    if (msg.type === "quota_sniffed") {
      if (Array.isArray(msg.rows) && msg.rows.length > 0) {
        forwardRowsToBackground(
          msg.rows,
          false,
          "sniff",
          msg.authuser,
          msg.authPrefix,
          msg.at
        );
      }
      return;
    }

    if (msg.type === "usage_structured_sniffed") {
      const bizSource =
        typeof msg.dataSource === "string" &&
        msg.dataSource &&
        msg.dataSource !== SRC_MAIN
          ? msg.dataSource
          : "usage_api";
      forwardUsageCalibration({
        short: msg.short,
        weekly: msg.weekly,
        authuser: msg.authuser,
        authPrefix: msg.authPrefix,
        observedAt: msg.observedAt,
        declaredAgeMs: msg.declaredAgeMs,
        declaredAgeText: msg.declaredAgeText,
        source: bizSource
      });
      return;
    }

    if (msg.type === "stream_state") {
      isStreaming = Boolean(msg.streaming);
      if (wrapperEl) {
        wrapperEl.classList.toggle("is-streaming", isStreaming);
      }
      if (msg.justFinished) {
        clearPostReplyTimers();
        const cycleNow = Date.now();
        const cycleId = ++postReplyCycleSeq;
        activePostReplyCycle = {
          id: cycleId,
          authuser: getAuthIndex(),
          startedAt: cycleNow,
          baseline: captureQuotaSnapshot(currentQuota, cycleNow),
          satisfied: false
        };
        postReplyTimers = [
          setTimeout(() => {
            if (
              activePostReplyCycle &&
              activePostReplyCycle.id === cycleId &&
              activePostReplyCycle.satisfied
            ) {
              return;
            }
            requestQuotaFromBridge({
              reason: "post_reply",
              postReplyCycleId: cycleId
            });
          }, 2000),
          setTimeout(() => {
            if (
              activePostReplyCycle &&
              activePostReplyCycle.id === cycleId &&
              activePostReplyCycle.satisfied
            ) {
              return;
            }
            requestQuotaFromBridge({
              reason: "post_reply",
              postReplyCycleId: cycleId
            });
          }, 6500)
        ];
      }
      return;
    }

    if (msg.type === "quota_result") {
      const pending = pendingRequests.get(msg.id);
      if (!pending) {
        // Ignore late or orphaned results whose request already timed out or never existed.
        return;
      }
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      syncIsFetching();

      if (pending.authuser !== getAuthIndex()) {
        renderUI();
        return;
      }

      if (msg.ok && Array.isArray(msg.rows)) {
        forwardRowsToBackground(
          msg.rows,
          msg.complete,
          "active_rpc",
          msg.authuser,
          msg.authPrefix,
          pending.sentAt
        );
        renderUI();
      } else {
        const errCode = msg.error || "fetch_failed";
        reportErrorToBackground(errCode, pending.sentAt, pending.authuser);
      }
    }
  });

  try {
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg && msg.type === "trigger_quota_fetch") {
          requestQuotaFromBridge({ reason: msg.reason || "alarm" });
          sendResponse({ ok: true });
          return true;
        }
        return false;
      });
    }

    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.ballPosition) {
          ballPosition = changes.ballPosition.newValue || null;
          applyPosition();
        }
        if (changes.quotaByAccount && changes.quotaByAccount.newValue) {
          const authIndex = getAuthIndex();
          const mine = changes.quotaByAccount.newValue[String(authIndex)];
          if (
            mine &&
            Number(mine.authuser || 0) === authIndex &&
            isQuotaNotOlderThanCurrent(mine)
          ) {
            currentQuota = mine;
            if (!mine.error) {
              lastError = null;
              if (
                activePostReplyCycle &&
                !activePostReplyCycle.satisfied &&
                mine.lastSyncScope === "both" &&
                Number(mine.observedAt || 0) >= activePostReplyCycle.startedAt
              ) {
                maybeSatisfyPostReplyCycle(
                  mine,
                  true,
                  Date.now(),
                  activePostReplyCycle.id
                );
              }
            } else if (!isFetching) {
              lastError = mine.error;
            }
            renderUI();
          }
        }
      });
    }
  } catch (_) {}

  // ---- Build Shadow DOM UI ------------------------------------------------
  const STYLES = `
    :host {
      all: initial;
      position: fixed;
      z-index: 2147483640;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
        "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    .gqb-wrapper,
    .gqb-wrapper[data-theme="dark"] {
      --gqb-ball-bg: radial-gradient(
        125% 125% at 28% 22%,
        rgba(42, 45, 55, 0.96) 0%,
        rgba(24, 25, 30, 0.97) 60%,
        rgba(16, 17, 20, 0.98) 100%
      );
      --gqb-ball-border: rgba(255, 255, 255, 0.12);
      --gqb-ball-border-hover: rgba(255, 255, 255, 0.24);
      --gqb-ball-shadow:
        0 8px 24px rgba(0, 0, 0, 0.42),
        0 2px 6px rgba(0, 0, 0, 0.28),
        inset 0 1px 0.5px rgba(255, 255, 255, 0.14);
      --gqb-ball-shadow-hover:
        0 12px 28px rgba(0, 0, 0, 0.5),
        0 3px 10px rgba(0, 0, 0, 0.32),
        inset 0 1px 0.5px rgba(255, 255, 255, 0.2);
      --gqb-track-stroke: rgba(255, 255, 255, 0.13);
      --gqb-mini-track-stroke: rgba(255, 255, 255, 0.15);
      --gqb-status-unknown: #64748b;
      --gqb-pop-bg: rgba(24, 24, 27, 0.97);
      --gqb-pop-border: rgba(255, 255, 255, 0.09);
      --gqb-pop-shadow:
        0 18px 42px rgba(0, 0, 0, 0.56),
        0 4px 12px rgba(0, 0, 0, 0.35),
        inset 0 1px 0 rgba(255, 255, 255, 0.06);
      --gqb-text-caption: #8e918f;
      --gqb-text-strong: #f3f4f6;
      --gqb-text-primary: #c4c7c5;
      --gqb-text-pct: #9aa0a6;
      --gqb-text-muted: #8a8d91;
      --gqb-text-warn: #f87171;
      --gqb-btn-hover-bg: rgba(255, 255, 255, 0.08);
      --gqb-btn-hover-color: #e3e3e3;
    }

    .gqb-wrapper[data-theme="light"] {
      --gqb-ball-bg: radial-gradient(
        125% 125% at 28% 22%,
        rgba(255, 255, 255, 0.96) 0%,
        rgba(244, 247, 252, 0.95) 60%,
        rgba(233, 238, 246, 0.97) 100%
      );
      --gqb-ball-border: rgba(15, 23, 42, 0.12);
      --gqb-ball-border-hover: rgba(15, 23, 42, 0.22);
      --gqb-ball-shadow:
        0 8px 22px rgba(15, 23, 42, 0.13),
        0 2px 6px rgba(15, 23, 42, 0.07),
        inset 0 1px 0.5px rgba(255, 255, 255, 0.92);
      --gqb-ball-shadow-hover:
        0 12px 28px rgba(15, 23, 42, 0.18),
        0 3px 10px rgba(15, 23, 42, 0.09),
        inset 0 1px 0.5px rgba(255, 255, 255, 0.98);
      --gqb-track-stroke: rgba(15, 23, 42, 0.13);
      --gqb-mini-track-stroke: rgba(15, 23, 42, 0.14);
      --gqb-status-unknown: #94a3b8;
      --gqb-pop-bg: rgba(255, 255, 255, 0.94);
      --gqb-pop-border: rgba(15, 23, 42, 0.09);
      --gqb-pop-shadow:
        0 16px 38px rgba(15, 23, 42, 0.14),
        0 4px 12px rgba(15, 23, 42, 0.06),
        inset 0 1px 0 rgba(255, 255, 255, 0.85);
      --gqb-text-caption: #6b7280;
      --gqb-text-strong: #1f1f1f;
      --gqb-text-primary: #3c4043;
      --gqb-text-pct: #374151;
      --gqb-text-muted: #6b7280;
      --gqb-text-warn: #dc2626;
      --gqb-btn-hover-bg: rgba(15, 23, 42, 0.06);
      --gqb-btn-hover-color: #1f1f1f;
    }

    .gqb-wrapper {
      position: fixed;
      right: 26px;
      bottom: 28px;
      width: 52px;
      height: 52px;
      pointer-events: auto;
      user-select: none;
      -webkit-user-select: none;
      touch-action: none;
    }

    .gqb-ball {
      position: relative;
      z-index: 1;
      width: 100%;
      height: 100%;
      border-radius: 50%;
      border: 1px solid var(--gqb-ball-border);
      background: var(--gqb-ball-bg);
      box-shadow: var(--gqb-ball-shadow);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      cursor: pointer;
      padding: 0;
      margin: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      outline: none;
      transition:
        transform 0.2s cubic-bezier(0.22, 1, 0.36, 1),
        background 0.25s ease,
        box-shadow 0.25s ease,
        border-color 0.25s ease;
    }

    .gqb-ball:hover {
      transform: scale(1.06);
      border-color: var(--gqb-ball-border-hover);
      box-shadow: var(--gqb-ball-shadow-hover);
    }

    .gqb-ball:active {
      transform: scale(0.96);
    }

    .gqb-wrapper.is-dragging .gqb-ball {
      cursor: grabbing;
      transform: scale(1.04);
      transition: none;
    }

    .gqb-ball-svg {
      width: 100%;
      height: 100%;
      display: block;
      overflow: visible;
    }

    .gqb-arc-track {
      fill: none;
      stroke: var(--gqb-track-stroke);
      stroke-width: 4.1;
      stroke-linecap: round;
      transition: stroke 0.25s ease;
    }

    .gqb-arc-fill {
      fill: none;
      stroke-width: 4.1;
      stroke-linecap: round;
      transition:
        stroke-dashoffset 0.55s cubic-bezier(0.22, 1, 0.36, 1),
        stroke 0.3s ease,
        opacity 0.25s ease,
        filter 0.3s ease;
    }

    .gqb-gemini-star {
      transform-origin: 32px 32px;
      transition: transform 0.35s cubic-bezier(0.22, 1, 0.36, 1), filter 0.3s ease;
      filter: drop-shadow(0 1px 4px rgba(114, 137, 255, 0.32));
    }

    .gqb-ball:hover .gqb-gemini-star {
      transform: scale(1.08) rotate(8deg);
      filter: drop-shadow(0 1px 6px rgba(138, 116, 249, 0.52));
    }

    .gqb-wrapper.is-streaming .gqb-gemini-star {
      animation: gqb-star-breathe 2.2s ease-in-out infinite;
    }

    @keyframes gqb-star-breathe {
      0%, 100% {
        transform: scale(0.95) rotate(0deg);
        filter: drop-shadow(0 0 4px rgba(79, 172, 254, 0.45));
      }
      50% {
        transform: scale(1.12) rotate(15deg);
        filter: drop-shadow(0 0 9px rgba(185, 115, 255, 0.8));
      }
    }

    /* Hover Popover Card — Adaptive Light & Dark Theme */
    .gqb-popover {
      position: absolute;
      z-index: 2;
      bottom: calc(100% + 12px);
      right: 0;
      width: 292px;
      max-width: calc(100vw - 20px);
      padding: 14px 16px 15px;
      box-sizing: border-box;
      border-radius: 14px;
      background: var(--gqb-pop-bg);
      border: 1px solid var(--gqb-pop-border);
      box-shadow: var(--gqb-pop-shadow);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      color: var(--gqb-text-primary);
      overflow-x: hidden;
      overflow-y: auto;
      overscroll-behavior: contain;
      opacity: 0;
      visibility: hidden;
      transform: translate3d(0, 6px, 0) scale(0.97);
      transform-origin: bottom right;
      transition:
        opacity 0.16s cubic-bezier(0.16, 1, 0.3, 1),
        transform 0.16s cubic-bezier(0.16, 1, 0.3, 1),
        visibility 0.16s,
        background 0.25s ease,
        border-color 0.25s ease,
        box-shadow 0.25s ease;
      pointer-events: none;
    }

    .gqb-popover.align-left {
      right: auto;
      left: 0;
      transform-origin: bottom left;
    }

    .gqb-popover.open-below {
      bottom: auto;
      top: calc(100% + 12px);
      transform: translate3d(0, -6px, 0) scale(0.97);
      transform-origin: top right;
    }

    .gqb-popover.open-below.align-left {
      transform-origin: top left;
    }

    .gqb-popover.open-left {
      transform: translate3d(6px, 0, 0) scale(0.97);
    }

    .gqb-popover.open-right {
      transform: translate3d(-6px, 0, 0) scale(0.97);
    }

    .gqb-popover.is-open {
      opacity: 1;
      visibility: visible;
      transform: translate3d(0, 0, 0) scale(1);
      pointer-events: auto;
    }

    .gqb-popover.is-compact {
      padding: 9px 12px 10px;
    }

    .gqb-popover.is-compact .gqb-pop-top {
      margin-bottom: 4px;
    }

    .gqb-popover.is-compact .gqb-pop-model {
      font-size: 13px;
      margin-bottom: 7px;
    }

    .gqb-popover.is-compact .gqb-row + .gqb-row {
      margin-top: 8px;
    }

    .gqb-pop-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .gqb-pop-caption {
      font-size: 12px;
      font-weight: 500;
      color: var(--gqb-text-caption);
      line-height: 1.3;
      letter-spacing: 0.01em;
      flex-shrink: 0;
      transition: color 0.2s ease;
    }

    .gqb-pop-actions {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 4px;
      min-width: 0;
      flex: 1;
    }

    .gqb-sync-status {
      font-size: 11.5px;
      font-weight: 400;
      color: var(--gqb-text-muted);
      line-height: 1.3;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      transition: color 0.2s ease;
    }

    .gqb-sync-status.is-warn {
      color: var(--gqb-text-warn);
    }

    .gqb-refresh-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--gqb-text-caption);
      width: 22px;
      height: 22px;
      flex-shrink: 0;
      border-radius: 6px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }

    .gqb-refresh-btn:hover {
      background: var(--gqb-btn-hover-bg);
      color: var(--gqb-btn-hover-color);
    }

    .gqb-refresh-btn.is-spinning svg {
      animation: gqb-spin 0.8s linear infinite;
    }

    @keyframes gqb-spin {
      to { transform: rotate(360deg); }
    }

    .gqb-pop-model {
      font-size: 14px;
      font-weight: 600;
      color: var(--gqb-text-strong);
      line-height: 1.35;
      margin-bottom: 12px;
      transition: color 0.2s ease;
    }

    .gqb-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }

    .gqb-row + .gqb-row {
      margin-top: 12px;
    }

    .gqb-row-left {
      display: flex;
      flex-direction: column;
      min-width: 0;
      flex: 1;
    }

    .gqb-row-title {
      font-size: 13.5px;
      font-weight: 400;
      color: var(--gqb-text-primary);
      line-height: 1.35;
      transition: color 0.2s ease;
    }

    .gqb-row-sub {
      font-size: 12.5px;
      font-weight: 400;
      color: var(--gqb-text-muted);
      line-height: 1.35;
      margin-top: 2px;
      overflow-wrap: break-word;
      transition: color 0.2s ease;
    }

    .gqb-row-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
      padding-top: 1px;
    }

    .gqb-row-pct {
      font-size: 13.5px;
      font-weight: 400;
      color: var(--gqb-text-pct);
      line-height: 1.35;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      transition: color 0.2s ease;
    }

    .gqb-mini-ring {
      width: 16px;
      height: 16px;
      display: block;
      flex-shrink: 0;
    }

    .gqb-mini-track {
      fill: none;
      stroke: var(--gqb-mini-track-stroke);
      stroke-width: 2.1;
      transition: stroke 0.25s ease;
    }

    .gqb-mini-fill {
      fill: none;
      stroke-width: 2.1;
      stroke-linecap: round;
      transform: rotate(-90deg);
      transform-origin: 8px 8px;
      transition:
        stroke-dashoffset 0.45s ease,
        stroke 0.3s ease,
        opacity 0.25s ease;
    }
  `;

  function createMiniRing() {
    const svg = svgEl("svg", {
      viewBox: "0 0 16 16",
      class: "gqb-mini-ring",
      "aria-hidden": "true"
    });
    const track = svgEl("circle", {
      cx: 8,
      cy: 8,
      r: 6.1,
      class: "gqb-mini-track"
    });
    const fill = svgEl("circle", {
      cx: 8,
      cy: 8,
      r: 6.1,
      pathLength: 100,
      "stroke-dasharray": "100",
      "stroke-dashoffset": "100",
      class: "gqb-mini-fill"
    });
    fill.style.opacity = "0";
    svg.appendChild(track);
    svg.appendChild(fill);
    return { svg, track, fill };
  }

  function createBallSvg() {
    const UPPER_D = "M 9.161 21.832 A 25 25 0 0 1 54.839 21.832";
    const LOWER_D = "M 7.015 31.128 A 25 25 0 1 0 56.985 31.128";

    const svg = svgEl("svg", {
      viewBox: "0 0 64 64",
      class: "gqb-ball-svg",
      "aria-hidden": "true"
    });

    const defs = svgEl("defs");
    const starGrad = svgEl("linearGradient", {
      id: "gqb-gemini-grad",
      x1: "18",
      y1: "18",
      x2: "46",
      y2: "46",
      gradientUnits: "userSpaceOnUse"
    });
    starGrad.appendChild(
      svgEl("stop", { offset: "0%", "stop-color": "#4facfe" })
    );
    starGrad.appendChild(
      svgEl("stop", { offset: "52%", "stop-color": "#9b72cb" })
    );
    starGrad.appendChild(
      svgEl("stop", { offset: "100%", "stop-color": "#d96570" })
    );
    defs.appendChild(starGrad);
    svg.appendChild(defs);

    upperTrackEl = svgEl("path", {
      d: UPPER_D,
      class: "gqb-arc-track"
    });
    lowerTrackEl = svgEl("path", {
      d: LOWER_D,
      class: "gqb-arc-track"
    });

    upperArcEl = svgEl("path", {
      d: UPPER_D,
      pathLength: 100,
      "stroke-dasharray": "100",
      "stroke-dashoffset": "100",
      class: "gqb-arc-fill"
    });
    upperArcEl.style.opacity = "0";

    lowerArcEl = svgEl("path", {
      d: LOWER_D,
      pathLength: 100,
      "stroke-dasharray": "100",
      "stroke-dashoffset": "100",
      class: "gqb-arc-fill"
    });
    lowerArcEl.style.opacity = "0";

    const starPath = svgEl("path", {
      d: "M 32 18.5 C 32.58 25.62 38.38 31.42 45.5 32 C 38.38 32.58 32.58 38.38 32 45.5 C 31.42 38.38 25.62 32.58 18.5 32 C 25.62 31.42 31.42 25.62 32 18.5 Z",
      fill: "url(#gqb-gemini-grad)",
      class: "gqb-gemini-star"
    });

    svg.appendChild(upperTrackEl);
    svg.appendChild(lowerTrackEl);
    svg.appendChild(upperArcEl);
    svg.appendChild(lowerArcEl);
    svg.appendChild(starPath);

    return svg;
  }

  function createRefreshIconSvg() {
    const svg = svgEl("svg", {
      viewBox: "0 0 16 16",
      width: 13,
      height: 13,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    });
    svg.appendChild(
      svgEl("path", {
        d: "M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.75v2.75h-2.75"
      })
    );
    return svg;
  }

  function buildWidget() {
    if (document.getElementById(HOST_ID)) return;
    if (!document.body) return;

    currentLocale = detectUiLocale();
    localeAppliedToWidget = false;
    const t = getUiStrings();

    hostEl = document.createElement("div");
    hostEl.id = HOST_ID;
    shadow = hostEl.attachShadow({ mode: "open" });

    const styleNode = document.createElement("style");
    styleNode.textContent = STYLES;
    shadow.appendChild(styleNode);

    wrapperEl = el("div", "gqb-wrapper");
    wrapperEl.setAttribute("lang", t.containerLang);

    ballBtn = el("button", "gqb-ball");
    ballBtn.type = "button";
    ballBtn.setAttribute("aria-label", t.openUsageAria);
    ballBtn.appendChild(createBallSvg());

    popoverEl = el("div", "gqb-popover");

    const topBar = el("div", "gqb-pop-top");
    captionEl = el("span", "gqb-pop-caption", t.usageCaption);
    const actionsEl = el("div", "gqb-pop-actions");
    syncStatusEl = el("span", "gqb-sync-status", t.statusSyncing);
    syncStatusEl.title = t.statusSyncing;

    refreshBtnEl = el("button", "gqb-refresh-btn");
    refreshBtnEl.type = "button";
    refreshBtnEl.title = t.refreshUsageTitle;
    refreshBtnEl.setAttribute("aria-label", t.refreshUsageAria);
    refreshBtnEl.appendChild(createRefreshIconSvg());
    refreshBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isUsagePagePath(location.pathname)) {
        lastUsageFingerprint = null;
        scheduleUsageDomScan(50);
      }
      requestQuotaFromBridge({ reason: "manual", force: true });
    });

    actionsEl.appendChild(syncStatusEl);
    actionsEl.appendChild(refreshBtnEl);
    topBar.appendChild(captionEl);
    topBar.appendChild(actionsEl);

    modelTitleEl = el("div", "gqb-pop-model", t.modelTitle);

    // Row 1: Weekly limit
    const weeklyRow = el("div", "gqb-row");
    const weeklyLeft = el("div", "gqb-row-left");
    weeklyTitleEl = el("div", "gqb-row-title", t.weeklyLimitTitle);
    weeklyResetTextEl = el("div", "gqb-row-sub", t.rowSyncingLive);
    weeklyLeft.appendChild(weeklyTitleEl);
    weeklyLeft.appendChild(weeklyResetTextEl);

    const weeklyRight = el("div", "gqb-row-right");
    weeklyPctTextEl = el("span", "gqb-row-pct", t.pctUnknown);
    const weeklyRing = createMiniRing();
    weeklyMiniTrackEl = weeklyRing.track;
    weeklyMiniArcEl = weeklyRing.fill;
    weeklyRight.appendChild(weeklyPctTextEl);
    weeklyRight.appendChild(weeklyRing.svg);

    weeklyRow.appendChild(weeklyLeft);
    weeklyRow.appendChild(weeklyRight);

    // Row 2: 5-hour limit
    const shortRow = el("div", "gqb-row");
    const shortLeft = el("div", "gqb-row-left");
    shortTitleEl = el("div", "gqb-row-title", t.shortLimitTitle);
    shortResetTextEl = el("div", "gqb-row-sub", t.rowSyncingLive);
    shortLeft.appendChild(shortTitleEl);
    shortLeft.appendChild(shortResetTextEl);

    const shortRight = el("div", "gqb-row-right");
    shortPctTextEl = el("span", "gqb-row-pct", t.pctUnknown);
    const shortRing = createMiniRing();
    shortMiniTrackEl = shortRing.track;
    shortMiniArcEl = shortRing.fill;
    shortRight.appendChild(shortPctTextEl);
    shortRight.appendChild(shortRing.svg);

    shortRow.appendChild(shortLeft);
    shortRow.appendChild(shortRight);

    popoverEl.appendChild(topBar);
    popoverEl.appendChild(modelTitleEl);
    popoverEl.appendChild(weeklyRow);
    popoverEl.appendChild(shortRow);

    wrapperEl.appendChild(popoverEl);
    wrapperEl.appendChild(ballBtn);
    shadow.appendChild(wrapperEl);
    document.body.appendChild(hostEl);

    localeAppliedToWidget = true;
    isPopoverOpen = false;
    currentTheme = null;
    lastPopoverContentKey = "";
    lastResizeObserverSize = null;
    applyThemeNow();
    ensureThemeObservers();
    ensureLocaleObserver();
    ensurePopoverResizeObserver();
    bindInteractions();
    applyPosition();
    renderUI();
  }

  // ---- Hover, Drag & Click Interactions -----------------------------------
  function getPopoverOpenState() {
    if (!popoverEl) return false;
    if (popoverEl.classList && typeof popoverEl.classList.contains === "function") {
      return popoverEl.classList.contains("is-open");
    }
    return isPopoverOpen;
  }

  function setPopoverOpen(open) {
    isPopoverOpen = Boolean(open);
    if (!popoverEl) return;
    if (isPopoverOpen) {
      popoverEl.classList.add("is-open");
    } else {
      popoverEl.classList.remove("is-open");
    }
  }

  function getViewportSize() {
    const docEl =
      typeof document !== "undefined" && document
        ? document.documentElement
        : null;
    const cw = docEl ? Number(docEl.clientWidth) : 0;
    const ch = docEl ? Number(docEl.clientHeight) : 0;
    const iw = typeof window !== "undefined" ? Number(window.innerWidth) : 0;
    const ih = typeof window !== "undefined" ? Number(window.innerHeight) : 0;
    const width =
      Number.isFinite(cw) && cw > 0
        ? Math.min(cw, Number.isFinite(iw) && iw > 0 ? iw : cw)
        : Number.isFinite(iw) && iw > 0
          ? iw
          : 1280;
    const height =
      Number.isFinite(ch) && ch > 0
        ? Math.min(ch, Number.isFinite(ih) && ih > 0 ? ih : ch)
        : Number.isFinite(ih) && ih > 0
          ? ih
          : 800;
    return { width, height };
  }

  function setStyleIfChanged(node, prop, val) {
    if (!node || !node.style) return;
    if (node.style[prop] !== val) {
      node.style[prop] = val;
    }
  }

  function getPopoverMargin(vw, vh) {
    if (vw >= 200 && vh >= 200) {
      return POPOVER_MARGIN;
    }
    return Math.min(
      POPOVER_MIN_MARGIN,
      Math.max(POPOVER_TIGHT_MARGIN, Math.floor(Math.min(vw, vh) / 20))
    );
  }

  function shouldUseCompactPopover(ballRect, vw, vh) {
    const margin = getPopoverMargin(vw, vh);
    const minMargin = Math.min(POPOVER_MIN_MARGIN, margin);
    const aboveRelaxed = ballRect.top - POPOVER_MIN_GAP - minMargin;
    const belowRelaxed = vh - ballRect.bottom - POPOVER_MIN_GAP - minMargin;
    const bestVert = Math.max(aboveRelaxed, belowRelaxed);
    if (bestVert >= 120) return false;
    const maxCardW = Math.max(0, vw - margin * 2);
    const targetW =
      maxCardW > 0
        ? Math.min(POPOVER_DEFAULT_WIDTH, maxCardW)
        : POPOVER_DEFAULT_WIDTH;
    const sideSpace = Math.max(
      ballRect.left - POPOVER_MIN_GAP - minMargin,
      vw - ballRect.right - POPOVER_MIN_GAP - minMargin
    );
    const sideMaxH = vh - minMargin * 2;
    if (sideSpace >= targetW && sideMaxH >= 150) return false;
    return true;
  }

  function measurePopoverNaturalSize(maxAllowedWidth) {
    const maxW = Math.max(0, Math.floor(maxAllowedWidth));
    const maxWStr = maxW > 0 ? maxW + "px" : "";
    setStyleIfChanged(popoverEl, "maxWidth", maxWStr);

    // Measure natural height via offsetHeight + scrollHeight without clearing
    // maxHeight so existing scrollTop is never reset during relayout.
    const rawW = Number(popoverEl.offsetWidth);
    const rawH = Number(popoverEl.offsetHeight);
    const scrollH = Number(popoverEl.scrollHeight);
    const clientH = Number(popoverEl.clientHeight);

    const width =
      Number.isFinite(rawW) && rawW > 0
        ? maxW > 0
          ? Math.min(rawW, maxW)
          : rawW
        : maxW > 0
          ? Math.min(POPOVER_DEFAULT_WIDTH, maxW)
          : POPOVER_DEFAULT_WIDTH;

    let height =
      Number.isFinite(rawH) && rawH > 0 ? rawH : POPOVER_FALLBACK_HEIGHT;
    if (
      Number.isFinite(scrollH) &&
      scrollH > 0 &&
      Number.isFinite(clientH) &&
      clientH > 0
    ) {
      const borderY = Math.max(0, rawH - clientH);
      height = Math.max(height, scrollH + borderY);
    }

    return { width, height, maxWStr };
  }

  function computePopoverPlacement(ballRect, cardW, cardH, vw, vh) {
    const margin = getPopoverMargin(vw, vh);
    const minMargin = Math.min(POPOVER_MIN_MARGIN, margin);
    const maxCardW = Math.max(0, vw - margin * 2);
    const maxCardH = Math.max(0, vh - margin * 2);
    const minMarginMaxH = Math.max(0, vh - minMargin * 2);
    let effectiveW = maxCardW > 0 ? Math.min(cardW, maxCardW) : cardW;

    const ballCenterX = ballRect.left + ballRect.width / 2;
    const ballCenterY = ballRect.top + ballRect.height / 2;
    const minLeft = margin;
    const maxLeft = Math.max(margin, vw - margin - effectiveW);

    const rightAlignedLeft = ballRect.right - effectiveW;
    const leftAlignedLeft = ballRect.left;
    const rightFits =
      rightAlignedLeft >= minLeft && ballRect.right <= vw - margin;
    const leftFits =
      leftAlignedLeft >= minLeft && leftAlignedLeft + effectiveW <= vw - margin;

    let horizLeft;
    let alignLeft = false;
    if (ballCenterX >= vw / 2) {
      if (rightFits) {
        horizLeft = rightAlignedLeft;
        alignLeft = false;
      } else if (leftFits) {
        horizLeft = leftAlignedLeft;
        alignLeft = true;
      } else {
        horizLeft = Math.min(maxLeft, Math.max(minLeft, rightAlignedLeft));
        alignLeft = horizLeft >= leftAlignedLeft;
      }
    } else {
      if (leftFits) {
        horizLeft = leftAlignedLeft;
        alignLeft = true;
      } else if (rightFits) {
        horizLeft = rightAlignedLeft;
        alignLeft = false;
      } else {
        horizLeft = Math.min(maxLeft, Math.max(minLeft, leftAlignedLeft));
        alignLeft = horizLeft >= leftAlignedLeft;
      }
    }

    const aboveFull = ballRect.top - POPOVER_GAP - margin;
    const belowFull = vh - ballRect.bottom - POPOVER_GAP - margin;

    let placement = "above";
    let cardLeft = horizLeft;
    let cardTop = margin;
    let maxHeight = null;
    let maxWidth = null;
    let usedHMargin = effectiveW <= maxCardW ? margin : minMargin;
    let usedVMargin = margin;

    if (cardH <= aboveFull) {
      placement = "above";
      cardTop = ballRect.top - POPOVER_GAP - cardH;
    } else if (cardH <= belowFull) {
      placement = "below";
      cardTop = ballRect.bottom + POPOVER_GAP;
    } else {
      const aboveRelaxed = ballRect.top - POPOVER_MIN_GAP - minMargin;
      const belowRelaxed = vh - ballRect.bottom - POPOVER_MIN_GAP - minMargin;
      const preferAbove = aboveRelaxed >= belowRelaxed;

      if (preferAbove && cardH <= aboveRelaxed) {
        placement = "above";
        const gap = Math.max(
          POPOVER_MIN_GAP,
          Math.min(POPOVER_GAP, ballRect.top - margin - cardH)
        );
        cardTop = Math.max(minMargin, ballRect.top - gap - cardH);
        usedVMargin = minMargin;
      } else if (!preferAbove && cardH <= belowRelaxed) {
        placement = "below";
        const gap = Math.max(
          POPOVER_MIN_GAP,
          Math.min(POPOVER_GAP, vh - margin - ballRect.bottom - cardH)
        );
        cardTop = Math.min(vh - minMargin - cardH, ballRect.bottom + gap);
        usedVMargin = minMargin;
      } else {
        const spaceLeftFull = ballRect.left - POPOVER_GAP - margin;
        const spaceRightFull = vw - ballRect.right - POPOVER_GAP - margin;
        const spaceLeftRelaxed = ballRect.left - POPOVER_MIN_GAP - minMargin;
        const spaceRightRelaxed =
          vw - ballRect.right - POPOVER_MIN_GAP - minMargin;
        const canPlaceLeftFull =
          spaceLeftRelaxed >= effectiveW && cardH <= minMarginMaxH;
        const canPlaceRightFull =
          spaceRightRelaxed >= effectiveW && cardH <= minMarginMaxH;

        if (canPlaceLeftFull || canPlaceRightFull) {
          const pickLeft =
            canPlaceLeftFull &&
            (!canPlaceRightFull || spaceLeftRelaxed >= spaceRightRelaxed);
          placement = pickLeft ? "left" : "right";
          const sideFull = pickLeft ? spaceLeftFull : spaceRightFull;
          const sideGap = sideFull >= effectiveW ? POPOVER_GAP : POPOVER_MIN_GAP;
          usedHMargin = sideFull >= effectiveW ? margin : minMargin;
          cardLeft = pickLeft
            ? ballRect.left - sideGap - effectiveW
            : ballRect.right + sideGap;
          usedVMargin = cardH <= maxCardH ? margin : minMargin;
          const minTop = usedVMargin;
          const maxTop = Math.max(usedVMargin, vh - usedVMargin - cardH);
          cardTop = Math.min(maxTop, Math.max(minTop, ballCenterY - cardH / 2));
          alignLeft = !pickLeft;
        } else {
          // Space is constrained on all sides: keep the popover strictly outside
          // the floating ball and enable internal vertical scrolling.
          let bestVertGap = POPOVER_MIN_GAP;
          let bestVertMargin = minMargin;
          let bestVertAbove = preferAbove;
          let bestVertH = Math.floor(preferAbove ? aboveRelaxed : belowRelaxed);

          if (bestVertH < 48) {
            const tightMargin = Math.min(POPOVER_TIGHT_MARGIN, minMargin);
            const tightAbove = Math.floor(
              ballRect.top - POPOVER_TIGHT_GAP - tightMargin
            );
            const tightBelow = Math.floor(
              vh - ballRect.bottom - POPOVER_TIGHT_GAP - tightMargin
            );
            const tightPreferAbove = tightAbove >= tightBelow;
            const tightBest = tightPreferAbove ? tightAbove : tightBelow;
            if (tightBest > bestVertH) {
              bestVertGap = POPOVER_TIGHT_GAP;
              bestVertMargin = tightMargin;
              bestVertAbove = tightPreferAbove;
              bestVertH = tightBest;
            }
          }

          const pickLeftSide = spaceLeftRelaxed >= spaceRightRelaxed;
          const bestSideW = Math.floor(
            pickLeftSide ? spaceLeftRelaxed : spaceRightRelaxed
          );
          const bestSideH = Math.floor(minMarginMaxH);
          const sideViable =
            bestSideW >= effectiveW || (bestVertH < 72 && bestSideW >= 200);

          if (sideViable && bestSideH > bestVertH) {
            placement = pickLeftSide ? "left" : "right";
            const sideW = Math.min(effectiveW, bestSideW);
            if (sideW < effectiveW) {
              maxWidth = sideW;
              effectiveW = sideW;
            }
            const sideFull = pickLeftSide ? spaceLeftFull : spaceRightFull;
            const sideGap =
              sideFull >= effectiveW ? POPOVER_GAP : POPOVER_MIN_GAP;
            usedHMargin = sideFull >= effectiveW ? margin : minMargin;
            usedVMargin = minMargin;
            maxHeight = Math.max(40, bestSideH);
            const usedH = Math.min(cardH, maxHeight);
            cardLeft = pickLeftSide
              ? ballRect.left - sideGap - effectiveW
              : ballRect.right + sideGap;
            const minTop = usedVMargin;
            const maxTop = Math.max(usedVMargin, vh - usedVMargin - usedH);
            cardTop = Math.min(
              maxTop,
              Math.max(minTop, ballCenterY - usedH / 2)
            );
            alignLeft = !pickLeftSide;
          } else {
            placement = bestVertAbove ? "above" : "below";
            usedVMargin = bestVertMargin;
            maxHeight = Math.max(1, bestVertH);
            const usedH = Math.min(cardH, maxHeight);
            cardTop = bestVertAbove
              ? ballRect.top - bestVertGap - usedH
              : ballRect.bottom + bestVertGap;
          }
        }
      }
    }

    const visibleH = maxHeight !== null ? Math.min(cardH, maxHeight) : cardH;
    const finalMinX = usedHMargin;
    const finalMaxX = Math.max(finalMinX, vw - finalMinX - effectiveW);
    cardLeft = Math.min(finalMaxX, Math.max(finalMinX, cardLeft));

    const finalMinY = usedVMargin;
    const finalMaxY = Math.max(finalMinY, vh - finalMinY - visibleH);
    cardTop = Math.min(finalMaxY, Math.max(finalMinY, cardTop));

    const originX = Math.max(
      0,
      Math.min(effectiveW, Math.round(ballCenterX - cardLeft))
    );
    const originY = Math.max(
      0,
      Math.min(visibleH, Math.round(ballCenterY - cardTop))
    );

    return {
      placement,
      alignLeft,
      left: cardLeft,
      top: cardTop,
      maxHeight,
      maxWidth,
      originX,
      originY
    };
  }

  function updatePopoverPlacement() {
    if (!wrapperEl || !popoverEl) return;
    if (isUpdatingPopoverPlacement) return;
    isUpdatingPopoverPlacement = true;
    try {
      const rect = wrapperEl.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
      const prevScrollTop = Number(popoverEl.scrollTop) || 0;
      const vp = getViewportSize();
      const margin = getPopoverMargin(vp.width, vp.height);
      const maxAllowedWidth = Math.max(0, vp.width - margin * 2);
      const compact = shouldUseCompactPopover(rect, vp.width, vp.height);

      popoverEl.classList.toggle("is-compact", compact);

      const size = measurePopoverNaturalSize(maxAllowedWidth);
      const pos = computePopoverPlacement(
        rect,
        size.width,
        size.height,
        vp.width,
        vp.height
      );

      popoverEl.classList.toggle("align-left", pos.alignLeft);
      popoverEl.classList.toggle("open-below", pos.placement === "below");
      popoverEl.classList.toggle("open-left", pos.placement === "left");
      popoverEl.classList.toggle("open-right", pos.placement === "right");

      const relLeft = Math.round((pos.left - rect.left) * 100) / 100;
      const relTop = Math.round((pos.top - rect.top) * 100) / 100;

      setStyleIfChanged(popoverEl, "left", relLeft + "px");
      setStyleIfChanged(popoverEl, "top", relTop + "px");
      setStyleIfChanged(popoverEl, "right", "auto");
      setStyleIfChanged(popoverEl, "bottom", "auto");
      setStyleIfChanged(
        popoverEl,
        "maxWidth",
        pos.maxWidth !== null ? pos.maxWidth + "px" : size.maxWStr
      );
      setStyleIfChanged(
        popoverEl,
        "maxHeight",
        pos.maxHeight !== null ? pos.maxHeight + "px" : ""
      );
      setStyleIfChanged(
        popoverEl,
        "transformOrigin",
        pos.originX + "px " + pos.originY + "px"
      );

      if (prevScrollTop > 0) {
        const nextScrollH = Number(popoverEl.scrollHeight);
        const nextClientH = Number(popoverEl.clientHeight);
        if (
          Number.isFinite(nextScrollH) &&
          Number.isFinite(nextClientH) &&
          nextClientH > 0
        ) {
          const maxScrollTop = Math.max(0, nextScrollH - nextClientH);
          const clampedScrollTop = Math.min(prevScrollTop, maxScrollTop);
          if (popoverEl.scrollTop !== clampedScrollTop) {
            popoverEl.scrollTop = clampedScrollTop;
          }
        }
      }

      const finalW = Number(popoverEl.offsetWidth);
      const finalH = Number(popoverEl.offsetHeight);
      if (
        Number.isFinite(finalW) &&
        finalW > 0 &&
        Number.isFinite(finalH) &&
        finalH > 0
      ) {
        lastResizeObserverSize = { w: finalW, h: finalH };
      }
    } finally {
      isUpdatingPopoverPlacement = false;
    }
  }

  function schedulePopoverPlacement() {
    if (!wrapperEl || !popoverEl || !getPopoverOpenState() || isDragging) return;
    if (placementRafPending) return;
    placementRafPending = true;
    const run = () => {
      placementRafPending = false;
      if (!wrapperEl || !popoverEl || !getPopoverOpenState() || isDragging) {
        return;
      }
      updatePopoverPlacement();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(run);
    } else {
      run();
    }
  }

  function readResizeEntrySize(entry) {
    if (entry && entry.borderBoxSize) {
      const box = Array.isArray(entry.borderBoxSize)
        ? entry.borderBoxSize[0]
        : entry.borderBoxSize;
      if (
        box &&
        typeof box.inlineSize === "number" &&
        typeof box.blockSize === "number"
      ) {
        return { w: box.inlineSize, h: box.blockSize };
      }
    }
    if (entry && entry.contentRect) {
      return {
        w: Number(entry.contentRect.width) || 0,
        h: Number(entry.contentRect.height) || 0
      };
    }
    return null;
  }

  function ensurePopoverResizeObserver() {
    if (typeof ResizeObserver !== "function" || !popoverEl) return;
    if (popoverResizeObserver && observedPopoverEl === popoverEl) return;
    if (popoverResizeObserver) {
      try {
        popoverResizeObserver.disconnect();
      } catch (_) {}
    }
    observedPopoverEl = popoverEl;
    lastResizeObserverSize = null;
    popoverResizeObserver = new ResizeObserver((entries) => {
      if (!getPopoverOpenState() || isDragging || isUpdatingPopoverPlacement) {
        return;
      }
      const entry = entries && entries.length > 0 ? entries[entries.length - 1] : null;
      const next = readResizeEntrySize(entry);
      if (!next) return;
      if (
        lastResizeObserverSize &&
        Math.abs(next.w - lastResizeObserverSize.w) < 1 &&
        Math.abs(next.h - lastResizeObserverSize.h) < 1
      ) {
        return;
      }
      lastResizeObserverSize = next;
      schedulePopoverPlacement();
    });
    popoverResizeObserver.observe(popoverEl);
  }

  function showPopover() {
    if (isDragging || !popoverEl) return;
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
    const wasOpen = getPopoverOpenState();
    checkRouteChange();
    renderUI();
    updatePopoverPlacement();
    setPopoverOpen(true);

    if (!wasOpen) {
      const nowMs = Date.now();
      const triggeredExpiry = maybeTriggerExpiryRefetch(nowMs);
      if (!triggeredExpiry) {
        maybeTriggerHoverRefetch(nowMs);
      }
    }
  }

  function scheduleHidePopover() {
    if (hoverHideTimer) clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      setPopoverOpen(false);
    }, 150);
  }

  function openUsageInNewTab() {
    const targetUrl = getUsagePageUrl();
    try {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    } catch (_) {}
  }

  function bindInteractions() {
    wrapperEl.addEventListener("mouseenter", showPopover);
    wrapperEl.addEventListener("mouseleave", scheduleHidePopover);

    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let moved = false;
    let activePointerId = null;
    let suppressNextClick = false;
    let suppressClickTimer = null;

    function clearSuppressNextClick() {
      suppressNextClick = false;
      if (suppressClickTimer) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
    }

    function markSuppressNextClick() {
      suppressNextClick = true;
      if (suppressClickTimer) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => {
        suppressNextClick = false;
        suppressClickTimer = null;
      }, 0);
    }

    ballBtn.addEventListener("click", (e) => {
      if (suppressNextClick) {
        clearSuppressNextClick();
        return;
      }
      if (isDragging) return;
      if (e && typeof e.preventDefault === "function") {
        e.preventDefault();
      }
      openUsageInNewTab();
    });

    ballBtn.addEventListener("auxclick", (e) => {
      if (e.button === 1) {
        e.preventDefault();
        openUsageInNewTab();
      }
    });

    ballBtn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      clearSuppressNextClick();
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      const rect = wrapperEl.getBoundingClientRect();
      origLeft = rect.left;
      origTop = rect.top;
      moved = false;
      try {
        ballBtn.setPointerCapture(e.pointerId);
      } catch (_) {}
    });

    ballBtn.addEventListener("pointermove", (e) => {
      if (activePointerId !== e.pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      if (!moved && Math.hypot(dx, dy) >= 5) {
        moved = true;
        isDragging = true;
        wrapperEl.classList.add("is-dragging");
        if (hoverHideTimer) {
          clearTimeout(hoverHideTimer);
          hoverHideTimer = null;
        }
        setPopoverOpen(false);
      }

      if (moved) {
        const margin = 10;
        const maxLeft = Math.max(margin, window.innerWidth - BALL_SIZE - margin);
        const maxTop = Math.max(margin, window.innerHeight - BALL_SIZE - margin);
        const nextLeft = Math.min(maxLeft, Math.max(margin, origLeft + dx));
        const nextTop = Math.min(maxTop, Math.max(margin, origTop + dy));

        wrapperEl.style.left = nextLeft + "px";
        wrapperEl.style.top = nextTop + "px";
        wrapperEl.style.right = "auto";
        wrapperEl.style.bottom = "auto";
      }
    });

    function finishPointer(e) {
      if (activePointerId !== e.pointerId) return;
      try {
        ballBtn.releasePointerCapture(e.pointerId);
      } catch (_) {}
      activePointerId = null;
      markSuppressNextClick();

      if (moved) {
        isDragging = false;
        wrapperEl.classList.remove("is-dragging");
        persistCurrentPosition();
      } else {
        openUsageInNewTab();
      }
    }

    ballBtn.addEventListener("pointerup", finishPointer);
    ballBtn.addEventListener("pointercancel", (e) => {
      if (activePointerId !== e.pointerId) return;
      activePointerId = null;
      isDragging = false;
      wrapperEl.classList.remove("is-dragging");
      markSuppressNextClick();
    });

    if (!windowResizeBound) {
      windowResizeBound = true;
      window.addEventListener("resize", applyPosition);
    }
  }

  function persistCurrentPosition() {
    if (!wrapperEl) return;
    const rect = wrapperEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isRight = rect.left + rect.width / 2 >= vw / 2;
    const isBottom = rect.top + rect.height / 2 >= vh / 2;

    ballPosition = {
      corner: (isBottom ? "b" : "t") + (isRight ? "r" : "l"),
      offsetX: Math.round(isRight ? vw - rect.right : rect.left),
      offsetY: Math.round(isBottom ? vh - rect.bottom : rect.top)
    };
    applyPosition();

    safeSendMessage({
      type: "save_position",
      ballPosition
    });
  }

  function applyPosition() {
    if (!wrapperEl) return;
    const margin = 10;
    const maxOffsetX = Math.max(margin, window.innerWidth - BALL_SIZE - margin);
    const maxOffsetY = Math.max(margin, window.innerHeight - BALL_SIZE - margin);

    if (!ballPosition || !ballPosition.corner) {
      wrapperEl.style.left = "auto";
      wrapperEl.style.top = "auto";
      wrapperEl.style.right = "26px";
      wrapperEl.style.bottom = "28px";
    } else {
      const ox = Math.min(maxOffsetX, Math.max(margin, Number(ballPosition.offsetX) || 26));
      const oy = Math.min(maxOffsetY, Math.max(margin, Number(ballPosition.offsetY) || 28));

      if (ballPosition.corner.endsWith("r")) {
        wrapperEl.style.right = ox + "px";
        wrapperEl.style.left = "auto";
      } else {
        wrapperEl.style.left = ox + "px";
        wrapperEl.style.right = "auto";
      }

      if (ballPosition.corner.startsWith("b")) {
        wrapperEl.style.bottom = oy + "px";
        wrapperEl.style.top = "auto";
      } else {
        wrapperEl.style.top = oy + "px";
        wrapperEl.style.bottom = "auto";
      }
    }

    if (getPopoverOpenState()) {
      schedulePopoverPlacement();
    }
  }

  // ---- Render Arcs, Mini Rings & Popover Values ---------------------------
  function updateGaugeVisual(arcNode, trackNode, pctTextNode, availPct, isMainArc) {
    if (!arcNode) return;
    const t = getUiStrings();

    // 1. Unknown / Expired / Unconfirmed legacy state: hide foreground stroke, show neutral gray track
    if (availPct === null || availPct === undefined || !Number.isFinite(availPct)) {
      arcNode.style.stroke = "var(--gqb-status-unknown)";
      arcNode.setAttribute("stroke", "var(--gqb-status-unknown)");
      arcNode.style.opacity = "0";
      arcNode.setAttribute("stroke-dashoffset", "100");
      if (isMainArc) {
        arcNode.style.filter = "none";
      }
      if (trackNode) {
        trackNode.style.stroke = "";
      }
      if (pctTextNode) {
        pctTextNode.textContent = t.pctUnknown;
        pctTextNode.style.color = "";
      }
      return;
    }

    const clamped = Math.max(0, Math.min(100, availPct));

    // 2. Exhausted (0% available): subtle red warning track + red 0% text
    if (clamped <= 0) {
      arcNode.style.stroke = "#ef4444";
      arcNode.setAttribute("stroke", "#ef4444");
      arcNode.style.opacity = "0";
      arcNode.setAttribute("stroke-dashoffset", "100");
      if (isMainArc) {
        arcNode.style.filter = "none";
      }
      if (trackNode) {
        trackNode.style.stroke = "rgba(239, 68, 68, 0.38)";
      }
      if (pctTextNode) {
        pctTextNode.textContent = t.pctZero;
        pctTextNode.style.color = "#ef4444";
      }
      return;
    }

    // 3. Active remaining quota (1%..100%)
    let strokeColor = "#57ab5a";
    let glowFilter = "drop-shadow(0 0 3px rgba(87, 171, 90, 0.28))";
    if (clamped <= 20) {
      strokeColor = "#ef4444";
      glowFilter = "drop-shadow(0 0 3.5px rgba(239, 68, 68, 0.32))";
    } else if (clamped <= 50) {
      strokeColor = "#f59e0b";
      glowFilter = "drop-shadow(0 0 3px rgba(245, 158, 11, 0.28))";
    }

    const visualPct = Math.max(0.8, clamped);
    arcNode.style.stroke = strokeColor;
    arcNode.setAttribute("stroke", strokeColor);
    arcNode.style.opacity = "1";
    arcNode.setAttribute("stroke-dashoffset", String(100 - visualPct));
    if (isMainArc) {
      arcNode.style.filter = glowFilter;
    }
    if (trackNode) {
      trackNode.style.stroke = "";
    }
    if (pctTextNode) {
      pctTextNode.textContent = t.pctLeft(Math.round(clamped));
      pctTextNode.style.color = "";
    }
  }

  function renderUI() {
    if (!wrapperEl) return;
    syncUiLocale(false);
    const nowMs = Date.now();

    if (refreshBtnEl) {
      refreshBtnEl.classList.toggle("is-spinning", isFetching);
    }

    const shortInfo = classifyWindowForDisplay(
      currentQuota ? currentQuota.short : null,
      nowMs
    );
    const weeklyInfo = classifyWindowForDisplay(
      currentQuota ? currentQuota.weekly : null,
      nowMs
    );

    const hasAnyDisplayable =
      shortInfo.status === "active" || weeklyInfo.status === "active";
    const bothActive =
      shortInfo.status === "active" && weeklyInfo.status === "active";
    const confirmedScope = getQuotaConfirmedScope(currentQuota);
    const weeklyOlderThanShort =
      bothActive &&
      (shortInfo.obsTs - weeklyInfo.obsTs > PARTIAL_DIVERGENCE_MS ||
        confirmedScope === "short_only");
    const shortOlderThanWeekly =
      bothActive &&
      (weeklyInfo.obsTs - shortInfo.obsTs > PARTIAL_DIVERGENCE_MS ||
        confirmedScope === "weekly_only");

    if (syncStatusEl) {
      const status = formatSyncStatus(nowMs, shortInfo, weeklyInfo);
      syncStatusEl.textContent = status.text;
      syncStatusEl.title = status.title || status.text;
      syncStatusEl.classList.toggle("is-warn", status.isWarn);
    }

    // Main floating ball arcs (upper short arc = 5h, lower long arc = weekly)
    updateGaugeVisual(upperArcEl, upperTrackEl, null, shortInfo.availPct, true);
    updateGaugeVisual(lowerArcEl, lowerTrackEl, null, weeklyInfo.availPct, true);

    // Popover Row 1: Weekly quota
    updateGaugeVisual(
      weeklyMiniArcEl,
      weeklyMiniTrackEl,
      weeklyPctTextEl,
      weeklyInfo.availPct,
      false
    );
    if (weeklyResetTextEl) {
      weeklyResetTextEl.textContent = formatResetCountdown(
        weeklyInfo,
        nowMs,
        "weekly",
        hasAnyDisplayable,
        weeklyOlderThanShort
      );
    }

    // Popover Row 2: 5-hour quota
    updateGaugeVisual(
      shortMiniArcEl,
      shortMiniTrackEl,
      shortPctTextEl,
      shortInfo.availPct,
      false
    );
    if (shortResetTextEl) {
      shortResetTextEl.textContent = formatResetCountdown(
        shortInfo,
        nowMs,
        "short",
        hasAnyDisplayable,
        shortOlderThanWeekly
      );
    }

    const contentKey =
      currentLocale +
      "|" +
      (syncStatusEl ? syncStatusEl.textContent : "") +
      "|" +
      (weeklyPctTextEl ? weeklyPctTextEl.textContent : "") +
      "|" +
      (weeklyResetTextEl ? weeklyResetTextEl.textContent : "") +
      "|" +
      (shortPctTextEl ? shortPctTextEl.textContent : "") +
      "|" +
      (shortResetTextEl ? shortResetTextEl.textContent : "");
    if (contentKey !== lastPopoverContentKey) {
      lastPopoverContentKey = contentKey;
      if (getPopoverOpenState()) {
        schedulePopoverPlacement();
      }
    }
  }

  // ---- Lifecycle & Bootstrapping ------------------------------------------
  function loadInitialState() {
    const authIndex = getAuthIndex();
    safeSendMessage(
      { type: "get_state", authuser: authIndex },
      (res, err) => {
        if (authIndex !== getAuthIndex()) return;
        if (err) {
          if (err.code === "context_invalidated") {
            lastError = "context_invalidated";
            renderUI();
          }
          return;
        }
        if (res && res.ok) {
          ballPosition = res.ballPosition || null;
          if (
            res.quota &&
            Number(res.quota.authuser || 0) === authIndex &&
            isQuotaNotOlderThanCurrent(res.quota)
          ) {
            currentQuota = res.quota;
          }
          applyPosition();
          renderUI();
        }
      }
    );
  }

  function boot() {
    ensureLocaleObserver();
    buildWidget();
    loadInitialState();
    postToBridge("bridge_ping");
    syncUsagePageObserver();
    requestQuotaFromBridge({ reason: "boot" });

    if (document.readyState !== "complete") {
      window.addEventListener(
        "load",
        () => {
          ensureLocaleObserver();
          syncUiLocale(true);
          scheduleThemeSync();
          syncUsagePageObserver();
        },
        { once: true }
      );
    }

    window.addEventListener("popstate", checkRouteChange);

    if (document.documentElement && typeof MutationObserver === "function") {
      const bodyObserver = new MutationObserver(() => {
        ensureLocaleObserver();
        if (document.body) {
          ensureThemeObservers();
          if (!document.getElementById(HOST_ID)) {
            buildWidget();
          }
          syncUsagePageObserver();
        }
      });
      bodyObserver.observe(document.documentElement, {
        childList: true,
        subtree: false
      });
    }

    setInterval(() => {
      checkRouteChange();
      if (document.visibilityState === "visible") {
        requestQuotaFromBridge({ reason: "poll" });
      }
    }, POLL_ACTIVE_MS);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        const nowMs = Date.now();
        checkRouteChange();
        ensureLocaleObserver();
        syncUiLocale(true);
        scheduleThemeSync();
        if (isUsagePagePath(location.pathname)) {
          scheduleUsageDomScan(200);
        }
        const lastObs = getQuotaObservedAt(currentQuota);
        const age = lastObs > 0 ? nowMs - lastObs : Infinity;
        if (age > 30 * 1000) {
          requestQuotaFromBridge({ reason: "visibility" });
        } else {
          renderUI();
          maybeTriggerExpiryRefetch(nowMs);
        }
      }
    });

    setInterval(() => {
      checkRouteChange();
      if (document.visibilityState === "visible") {
        const nowMs = Date.now();
        renderUI();
        maybeTriggerExpiryRefetch(nowMs);
      }
    }, COUNTDOWN_TICK_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
