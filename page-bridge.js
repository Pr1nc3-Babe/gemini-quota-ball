// page-bridge.js — Runs in gemini.google.com MAIN world at document_start.
//
// Responsibilities:
// 1. Passively sniff Gemini's own BardFrontendService.CheckGeminiQuota (rpcid "qpEbW")
//    responses, explicitly typed usage payloads (e.g. GXU_FIVE_HOURLY / GXU_WEEKLY),
//    and StreamGenerate lifecycle events so quota updates immediately after every reply.
// 2. Actively query rpcid "qpEbW" using the page's own WIZ_global_data session tokens
//    (same origin, cookies, and multi-account /u/<N>/ prefix).
(() => {
  "use strict";
  if (window.__geminiQuotaBallBridge) return;
  window.__geminiQuotaBallBridge = true;

  const SRC_MAIN = "gqb-main";
  const SRC_ISO = "gqb-isolated";
  const RPC_QUOTA = "qpEbW"; // BardFrontendService.CheckGeminiQuota
  const EXPLICIT_SHORT_TYPE = "GXU_FIVE_HOURLY";
  const EXPLICIT_WEEKLY_TYPE = "GXU_WEEKLY";
  const BATCH_RE = /\/batchexecute\b/;
  const GEN_RE = /\/StreamGenerate\b/;
  const USAGE_API_RE = /\/_\/BardChatUi\/|\/batchexecute\b/;
  const USAGE_PATH_RE = /^(?:\/u\/\d+)?\/usage(?:\/|$)/i;

  const ARGS_COMPUTE = JSON.stringify([[[1, 2]]]);
  const ARGS_ALL = "[]";

  const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1);
  const MAX_PLAUSIBLE_EPOCH_MS = Date.UTC(2100, 0, 1);

  const nativeFetch = window.fetch.bind(window);
  let reqSeq = Math.floor(Math.random() * 8000) + 1000;
  let lastSniffed = null;
  let lastStructuredUsage = null;
  let activeStreams = 0;

  function emit(type, payload) {
    try {
      const data = payload && typeof payload === "object" ? payload : null;
      window.postMessage(
        Object.assign({}, data, { source: SRC_MAIN, type }),
        location.origin
      );
    } catch (_) {}
  }

  function getAuthPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function getAuthIndex() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? Number(m[1]) : 0;
  }

  function isUsagePage() {
    return USAGE_PATH_RE.test(location.pathname || "");
  }

  function toFiniteNum(v) {
    if (v === null || v === undefined || typeof v === "boolean") return null;
    if (typeof v === "string" && v.trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  // Extract WIZ_global_data tokens from global object or inline bootstrap scripts.
  function readWizTokensOnce() {
    const w = window.WIZ_global_data;
    if (w && w.SNlM0e) {
      return {
        at: String(w.SNlM0e),
        bl: String(w.cfb2h || ""),
        sid: String(w.FdrFJe || "")
      };
    }
    try {
      const scripts = document.scripts || [];
      for (let i = 0; i < scripts.length; i++) {
        const txt = scripts[i].textContent || "";
        if (txt.indexOf("SNlM0e") === -1) continue;
        const atMatch = txt.match(/"SNlM0e"\s*:\s*"([^"]+)"/);
        if (atMatch && atMatch[1]) {
          const blMatch = txt.match(/"cfb2h"\s*:\s*"([^"]+)"/);
          const sidMatch = txt.match(/"FdrFJe"\s*:\s*"([^"]+)"/);
          return {
            at: atMatch[1],
            bl: blMatch ? blMatch[1] : "",
            sid: sidMatch ? sidMatch[1] : ""
          };
        }
      }
    } catch (_) {}
    return null;
  }

  function waitForWizTokens(timeoutMs = 7500) {
    const immediate = readWizTokensOnce();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const found = readWizTokensOnce();
        if (found) {
          clearInterval(timer);
          resolve(found);
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          clearInterval(timer);
          resolve(null);
        }
      }, 250);
    });
  }

  // Parse Google batchexecute response frames: ["wrb.fr", rpcid, jsonPayload, ...]
  function parseBatchExecute(rawText) {
    const envelopes = [];
    if (typeof rawText !== "string" || !rawText) return envelopes;
    const lines = rawText.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith("[")) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      for (let j = 0; j < parsed.length; j++) {
        const item = parsed[j];
        if (!Array.isArray(item) || item[0] !== "wrb.fr") continue;
        let payload = null;
        if (typeof item[2] === "string") {
          try {
            payload = JSON.parse(item[2]);
          } catch (_) {}
        }
        const errCode = Array.isArray(item[5]) ? item[5][0] : null;
        envelopes.push({
          rpc: item[1],
          data: payload,
          error: errCode
        });
      }
    }
    return envelopes;
  }

  function extractQuotaRows(rawText) {
    const rows = [];
    let sawQuota = false;
    let rpcError = null;
    const frames = parseBatchExecute(rawText);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.rpc !== RPC_QUOTA) continue;
      sawQuota = true;
      if (f.error != null) {
        rpcError = f.error;
        continue;
      }
      if (Array.isArray(f.data) && Array.isArray(f.data[0])) {
        rows.push(...f.data[0]);
      }
    }
    return { sawQuota, rows, error: rpcError };
  }

  // ---- Explicitly typed structured usage extraction (GXU_FIVE_HOURLY / GXU_WEEKLY) ----
  function parsePlausibleTimestampMs(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return null;
      const numeric = toFiniteNum(trimmed);
      if (numeric !== null) {
        return parsePlausibleTimestampMs(numeric);
      }
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) {
        const ms = Date.parse(trimmed);
        if (Number.isFinite(ms) && ms >= MIN_PLAUSIBLE_EPOCH_MS && ms <= MAX_PLAUSIBLE_EPOCH_MS) {
          return ms;
        }
      }
      return null;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      if (val >= MIN_PLAUSIBLE_EPOCH_MS && val <= MAX_PLAUSIBLE_EPOCH_MS) {
        return Math.round(val);
      }
      const asMs = val * 1000;
      if (asMs >= MIN_PLAUSIBLE_EPOCH_MS && asMs <= MAX_PLAUSIBLE_EPOCH_MS) {
        return Math.round(asMs);
      }
      return null;
    }
    if (Array.isArray(val) && val.length >= 1) {
      const sec = toFiniteNum(val[0]);
      if (sec === null || sec <= 0) return null;
      const nanos = toFiniteNum(val[1]) || 0;
      const ms = Math.round(sec * 1000 + nanos / 1e6);
      if (ms >= MIN_PLAUSIBLE_EPOCH_MS && ms <= MAX_PLAUSIBLE_EPOCH_MS) {
        return ms;
      }
      return null;
    }
    if (typeof val === "object") {
      const sec = toFiniteNum(val.seconds !== undefined ? val.seconds : val.sec);
      if (sec !== null && sec > 0) {
        const nanos = toFiniteNum(val.nanos !== undefined ? val.nanos : val.nanoseconds) || 0;
        const ms = Math.round(sec * 1000 + nanos / 1e6);
        if (ms >= MIN_PLAUSIBLE_EPOCH_MS && ms <= MAX_PLAUSIBLE_EPOCH_MS) {
          return ms;
        }
      }
    }
    return null;
  }

  function extractExplicitResetMs(obj) {
    if (!obj || typeof obj !== "object") return null;
    const keys = [
      "resetTime",
      "resetsAt",
      "refreshTime",
      "nextResetTime",
      "windowResetTime",
      "resetTimestamp",
      "windowRefreshesAt",
      "refreshesAt"
    ];

    function checkDirect(node) {
      for (let i = 0; i < keys.length; i++) {
        if (Object.prototype.hasOwnProperty.call(node, keys[i])) {
          const ms = parsePlausibleTimestampMs(node[keys[i]]);
          if (ms !== null) return ms;
        }
      }
      return null;
    }

    const directMs = checkDirect(obj);
    if (directMs !== null) return directMs;

    const queue = [];
    function enqueueNested(parent, depth) {
      if (depth > 3) return;
      if (Object.prototype.hasOwnProperty.call(parent, "gxu")) {
        const gxuVal = parent.gxu;
        if (gxuVal && typeof gxuVal === "object" && !Array.isArray(gxuVal)) {
          queue.push({ node: gxuVal, depth });
        }
      }
      const propNames = Object.keys(parent);
      for (let i = 0; i < propNames.length; i++) {
        const k = propNames[i];
        if (k === "gxu") continue;
        const val = parent[k];
        if (!val || typeof val !== "object" || Array.isArray(val)) continue;
        if (
          Object.prototype.hasOwnProperty.call(val, "percentageUsed") ||
          val.poolType === EXPLICIT_SHORT_TYPE ||
          val.poolType === EXPLICIT_WEEKLY_TYPE ||
          val.type === EXPLICIT_SHORT_TYPE ||
          val.type === EXPLICIT_WEEKLY_TYPE
        ) {
          continue;
        }
        queue.push({ node: val, depth });
      }
    }

    enqueueNested(obj, 1);
    while (queue.length > 0) {
      const item = queue.shift();
      const nestedMs = checkDirect(item.node);
      if (nestedMs !== null) return nestedMs;
      enqueueNested(item.node, item.depth + 1);
    }

    return null;
  }

  function resolveValidatedPercentageUsed(cand, batchScaleHint) {
    const raw = cand.rawPercentageUsed;
    if (raw === null || raw < 0 || raw > 100) return null;
    // 0 is unambiguous across both 0..1 ratio and 0..100 percentage scales.
    if (raw === 0) return 0;
    // Values in (1, 100] are unambiguously on the 0..100 percentage scale.
    if (raw > 1 && raw <= 100) return raw;

    // For (0, 1], require explicit corroboration; never guess scale.
    if (cand.percentageRemaining !== null && cand.percentageRemaining >= 0) {
      if (Math.abs(raw + cand.percentageRemaining - 1) <= 0.02) {
        return raw * 100;
      }
      if (Math.abs(raw + cand.percentageRemaining - 100) <= 1) {
        return raw;
      }
    }
    if (cand.usedCount !== null && cand.limitCount !== null && cand.limitCount > 0) {
      const ratio = cand.usedCount / cand.limitCount;
      const pct = ratio * 100;
      if (Math.abs(raw - ratio) <= 0.02 && Math.abs(raw - pct) > 0.5) {
        return raw * 100;
      }
      if (Math.abs(raw - pct) <= 1 && Math.abs(raw - ratio) > 0.02) {
        return raw;
      }
    }
    if (batchScaleHint === "percent") {
      return raw;
    }
    if (batchScaleHint === "ratio") {
      return raw * 100;
    }
    return null;
  }

  function collectExplicitUsageCandidates(node, out, depth) {
    if (!node || typeof node !== "object" || depth > 12) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        collectExplicitUsageCandidates(node[i], out, depth + 1);
      }
      return;
    }

    let matchedKind = null;
    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const val = node[keys[i]];
      if (val === EXPLICIT_SHORT_TYPE) {
        matchedKind = "short";
        break;
      }
      if (val === EXPLICIT_WEEKLY_TYPE) {
        matchedKind = "weekly";
        break;
      }
    }

    if (
      matchedKind &&
      Object.prototype.hasOwnProperty.call(node, "percentageUsed")
    ) {
      const rawPercentageUsed = toFiniteNum(node.percentageUsed);
      if (rawPercentageUsed !== null && rawPercentageUsed >= 0 && rawPercentageUsed <= 100) {
        out.push({
          kind: matchedKind,
          rawPercentageUsed,
          percentageRemaining: toFiniteNum(node.percentageRemaining),
          usedCount: toFiniteNum(
            node.used !== undefined ? node.used : node.currentUsage
          ),
          limitCount: toFiniteNum(
            node.limit !== undefined ? node.limit : node.usageLimit
          ),
          resetsAt: extractExplicitResetMs(node)
        });
      }
    }

    for (let i = 0; i < keys.length; i++) {
      const val = node[keys[i]];
      if (val && typeof val === "object") {
        collectExplicitUsageCandidates(val, out, depth + 1);
      }
    }
  }

  function extractExplicitUsageFromText(rawText) {
    if (typeof rawText !== "string" || !rawText) return null;
    if (
      rawText.indexOf(EXPLICIT_SHORT_TYPE) === -1 &&
      rawText.indexOf(EXPLICIT_WEEKLY_TYPE) === -1
    ) {
      return null;
    }

    const roots = [];
    const frames = parseBatchExecute(rawText);
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].error == null && frames[i].data !== null) {
        roots.push(frames[i].data);
      }
    }

    if (roots.length === 0) {
      const cleaned = rawText.replace(/^\)\]\}'\s*/, "").trim();
      if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
        try {
          roots.push(JSON.parse(cleaned));
        } catch (_) {}
      }
    }

    const candidates = [];
    for (let i = 0; i < roots.length; i++) {
      collectExplicitUsageCandidates(roots[i], candidates, 0);
    }
    if (candidates.length === 0) return null;

    // Infer batch scale ONLY from unambiguous evidence within the same response.
    let batchScaleHint = null;
    let sawPercent = false;
    let sawRatio = false;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c.rawPercentageUsed > 1 && c.rawPercentageUsed <= 100) {
        sawPercent = true;
      } else if (c.rawPercentageUsed > 0 && c.rawPercentageUsed <= 1) {
        if (c.percentageRemaining !== null && c.percentageRemaining >= 0) {
          if (Math.abs(c.rawPercentageUsed + c.percentageRemaining - 1) <= 0.02) {
            sawRatio = true;
          } else if (Math.abs(c.rawPercentageUsed + c.percentageRemaining - 100) <= 1) {
            sawPercent = true;
          }
        }
      }
    }
    if (sawPercent && !sawRatio) batchScaleHint = "percent";
    else if (sawRatio && !sawPercent) batchScaleHint = "ratio";

    let shortWin = null;
    let weeklyWin = null;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      const usedPct = resolveValidatedPercentageUsed(c, batchScaleHint);
      if (usedPct === null) continue;
      const win = {
        usedPct,
        resetsAt: c.resetsAt
      };
      if (c.kind === "short") {
        if (!shortWin || (win.resetsAt !== null && shortWin.resetsAt === null)) {
          shortWin = win;
        }
      } else if (c.kind === "weekly") {
        if (!weeklyWin || (win.resetsAt !== null && weeklyWin.resetsAt === null)) {
          weeklyWin = win;
        }
      }
    }

    if (!shortWin && !weeklyWin) return null;
    return { short: shortWin, weekly: weeklyWin };
  }

  async function callQuotaRpc(tokens, argsJson) {
    const cleanPath = location.pathname.replace(/^\/u\/\d+/, "") || "/app";
    const qs = new URLSearchParams({
      rpcids: RPC_QUOTA,
      "source-path": cleanPath,
      bl: tokens.bl || "",
      "f.sid": tokens.sid || "",
      hl: document.documentElement.lang || navigator.language || "zh-CN",
      _reqid: String((reqSeq += 100000)),
      rt: "c"
    });

    const body = new URLSearchParams({
      "f.req": JSON.stringify([[[RPC_QUOTA, argsJson, null, "generic"]]]),
      at: tokens.at
    });

    const endpoint =
      getAuthPrefix() + "/_/BardChatUi/data/batchexecute?" + qs.toString();

    const res = await nativeFetch(endpoint, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
        "x-same-domain": "1"
      },
      body
    });

    if (res.url && /accounts\.google\.com/i.test(res.url)) {
      throw new Error("signed_out");
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error("signed_out");
    }
    if (!res.ok) {
      throw new Error("http_" + res.status);
    }
    const text = await res.text();
    return extractQuotaRows(text);
  }

  async function fetchQuotaNow() {
    const tokens = await waitForWizTokens(7500);
    if (!tokens || !tokens.at) {
      throw new Error("signed_out");
    }

    const results = await Promise.allSettled([
      callQuotaRpc(tokens, ARGS_COMPUTE),
      callQuotaRpc(tokens, ARGS_ALL)
    ]);

    const rows = [];
    let error = null;
    let firstFailureReason = null;
    let complete = true;
    let hasValidQuotaFrame = false;

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status !== "fulfilled") {
        complete = false;
        const msg = String((r.reason && r.reason.message) || r.reason || "fetch_failed");
        if (msg === "signed_out" || firstFailureReason === null) {
          firstFailureReason = msg;
        }
        continue;
      }

      if (r.value.sawQuota && r.value.error == null) {
        hasValidQuotaFrame = true;
      }

      if (Array.isArray(r.value.rows)) {
        rows.push(...r.value.rows);
      }

      if (r.value.error != null || !r.value.sawQuota) {
        const frameErr =
          r.value.error != null ? String(r.value.error) : "no_quota_frame";
        error = frameErr;
        if (firstFailureReason === null) {
          firstFailureReason = frameErr;
        }
        complete = false;
      }
    }

    if (!hasValidQuotaFrame) {
      throw new Error(firstFailureReason || error || "no_quota_frame");
    }

    return {
      rows,
      error,
      complete,
      authuser: getAuthIndex(),
      authPrefix: getAuthPrefix()
    };
  }

  // ---- Passive network sniffing -------------------------------------------
  function getUrlString(input) {
    try {
      if (typeof input === "string") return input;
      if (input && typeof input.url === "string") return input.url;
      return String(input || "");
    } catch (_) {
      return "";
    }
  }

  function bodyMayContainQuota(body) {
    try {
      if (!body) return false;
      if (typeof body === "string") return body.indexOf(RPC_QUOTA) !== -1;
      if (body instanceof URLSearchParams) {
        const freq = body.get("f.req") || "";
        return freq.indexOf(RPC_QUOTA) !== -1;
      }
    } catch (_) {}
    return false;
  }

  function isQuotaRequest(url, init) {
    if (!BATCH_RE.test(url)) return false;
    if (url.indexOf(RPC_QUOTA) !== -1) return true;
    return Boolean(init && bodyMayContainQuota(init.body));
  }

  function shouldInspectForExplicitUsage(url) {
    if (!url) return false;
    if (GEN_RE.test(url)) return false;
    if (isUsagePage() && USAGE_API_RE.test(url)) return true;
    return BATCH_RE.test(url);
  }

  function handleSniffedResponseText(rawText, isQuota) {
    if (typeof rawText !== "string" || !rawText) return;
    if (isQuota) {
      const parsed = extractQuotaRows(rawText);
      if (parsed.sawQuota && parsed.rows.length > 0) {
        lastSniffed = {
          rows: parsed.rows,
          authuser: getAuthIndex(),
          authPrefix: getAuthPrefix(),
          at: Date.now()
        };
        emit("quota_sniffed", lastSniffed);
      }
    }

    const explicit = extractExplicitUsageFromText(rawText);
    if (explicit) {
      lastStructuredUsage = {
        short: explicit.short,
        weekly: explicit.weekly,
        authuser: getAuthIndex(),
        authPrefix: getAuthPrefix(),
        observedAt: Date.now(),
        source: "usage_api",
        dataSource: "usage_api"
      };
      emit("usage_structured_sniffed", lastStructuredUsage);
    }
  }

  function notifyStreamStart() {
    activeStreams++;
    emit("stream_state", { streaming: true, authuser: getAuthIndex() });
  }

  function notifyStreamEnd() {
    activeStreams = Math.max(0, activeStreams - 1);
    emit("stream_state", {
      streaming: activeStreams > 0,
      justFinished: true,
      authuser: getAuthIndex()
    });
  }

  window.fetch = function (input, init) {
    const url = getUrlString(input);
    const isStream = GEN_RE.test(url);
    const isQuota = isQuotaRequest(url, init);
    const inspectExplicit = !isStream && (isQuota || shouldInspectForExplicitUsage(url));

    if (isStream) notifyStreamStart();
    const promise = nativeFetch(input, init);

    if (isQuota || inspectExplicit) {
      promise
        .then((res) => res.clone().text())
        .then((txt) => handleSniffedResponseText(txt, isQuota))
        .catch(() => {});
    }
    if (isStream) {
      promise
        .then((res) => res.clone().text())
        .then(notifyStreamEnd, notifyStreamEnd)
        .catch(notifyStreamEnd);
    }

    return promise;
  };

  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      this.__gqbUrl = String(url || "");
    } catch (_) {}
    return origXhrOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const url = this.__gqbUrl || "";
    const isQuota =
      BATCH_RE.test(url) &&
      (url.indexOf(RPC_QUOTA) !== -1 || bodyMayContainQuota(body));
    const isStream = GEN_RE.test(url);
    const inspectExplicit = !isStream && (isQuota || shouldInspectForExplicitUsage(url));

    if (isQuota || inspectExplicit) {
      this.addEventListener("load", () => {
        try {
          if (this.responseType === "" || this.responseType === "text") {
            handleSniffedResponseText(this.responseText, isQuota);
          }
        } catch (_) {}
      });
    } else if (isStream) {
      notifyStreamStart();
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          notifyStreamEnd();
        }
      };
      this.addEventListener("loadend", done);
    }
    return origXhrSend.apply(this, arguments);
  };

  // ---- Message bridge with content.js -------------------------------------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== SRC_ISO) return;

    if (msg.type === "bridge_ping") {
      emit("bridge_ready", {
        authuser: getAuthIndex(),
        authPrefix: getAuthPrefix(),
        lastSniffed,
        lastStructuredUsage
      });
      return;
    }

    if (msg.type === "fetch_quota") {
      const reqId = msg.id;
      const sentAt = toFiniteNum(msg.sentAt) || Date.now();
      const reqAuth = getAuthIndex();
      fetchQuotaNow().then(
        (res) => {
          emit("quota_result", {
            id: reqId,
            sentAt,
            ok: true,
            rows: res.rows,
            complete: res.complete,
            rpcError: res.error,
            authuser: res.authuser,
            authPrefix: res.authPrefix
          });
        },
        (err) => {
          emit("quota_result", {
            id: reqId,
            sentAt,
            ok: false,
            error: String((err && err.message) || err || "unknown_error"),
            authuser: reqAuth,
            authPrefix: getAuthPrefix()
          });
        }
      );
    }
  });

  emit("bridge_ready", {
    authuser: getAuthIndex(),
    authPrefix: getAuthPrefix(),
    lastSniffed: null,
    lastStructuredUsage: null
  });
})();
