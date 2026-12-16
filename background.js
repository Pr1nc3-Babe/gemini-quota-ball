// background.js — Pure background service worker for Gemini Quota Ball.
//
// Normalizes raw CheckGeminiQuota ("qpEbW") rows into 5-hour (short) and weekly
// compute limits using per-account physical-invariant self-calibration over
// composite type signatures, accepts official /usage page calibrations, caches
// quota per Google account index (authuser), persists floating ball drag
// position, and runs periodic refresh alarms.

"use strict";

const ALARM_NAME = "gqb-periodic-poll";
const COMPUTE_ACTION = 2;
const WEEKLY_CERTAIN_MIN_MS = 6 * 60 * 60 * 1000; // > 6h reset is physically guaranteed weekly
const SHORT_PHYSICAL_MAX_MS = 5.5 * 60 * 60 * 1000; // <= 5.5h reset fits 5-hour rolling window
const DEDUPE_RESET_TOLERANCE_MS = 120 * 1000; // <= 120s tolerance for parallel RPC duplicates
const STALE_TIME_TOLERANCE_MS = 5 * 1000;

const TRUSTED_SOURCES = {
  usage_api: 3,
  usage_dom: 3,
  compute_rpc: 2,
  compute_sniff: 2
};

const STORAGE_KEYS = {
  QUOTA_BY_ACCOUNT: "quotaByAccount",
  BALL_POSITION: "ballPosition",
  VERIFIED_TYPE_MAP_BY_ACCOUNT: "verifiedTypeMapByAccount"
};

async function getStorage(key, fallback) {
  const data = await chrome.storage.local.get(key);
  return data[key] !== undefined ? data[key] : fallback;
}

// ---- Quota row normalization ----------------------------------------------
function toFiniteNumber(v) {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function timestampTupleToMs(tuple) {
  if (!Array.isArray(tuple) || tuple.length === 0) return null;
  const sec = toFiniteNumber(tuple[0]);
  if (sec === null || sec <= 0) return null;
  const nanos = toFiniteNumber(tuple[1]) || 0;
  return Math.round(sec * 1000 + nanos / 1e6);
}

function computeAvailPct(usedPct) {
  const clampedUsed = Math.max(0, Math.min(100, Number(usedPct)));
  if (clampedUsed <= 0) return 100;
  if (clampedUsed >= 100) return 0;
  return Math.max(1, Math.min(100, Math.round(100 - clampedUsed)));
}

function getSourceTrustLevel(source) {
  return Object.prototype.hasOwnProperty.call(TRUSTED_SOURCES, source)
    ? TRUSTED_SOURCES[source]
    : 0;
}

function isTrustedWindow(win) {
  if (!win || typeof win !== "object") return false;
  if (win.trusted === false) return false;
  if (typeof win.availPct !== "number" || !Number.isFinite(win.availPct)) return false;
  if (typeof win.updatedAt !== "number" || !Number.isFinite(win.updatedAt) || win.updatedAt <= 0) {
    return false;
  }
  return getSourceTrustLevel(win.source) > 0;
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
  const dataTs = toFiniteNumber(win.dataUpdatedAt);
  if (dataTs !== null && dataTs > 0) return dataTs;
  const updTs = toFiniteNumber(win.updatedAt);
  return updTs !== null && updTs > 0 ? updTs : 0;
}

function getComputeTypeKey(r) {
  if (r.unit === null && r.subType === null) return null;
  const modePart = r.mode !== null ? String(r.mode) : "_";
  const actionPart = r.action !== null ? String(r.action) : "_";
  const subTypePart = r.subType !== null ? String(r.subType) : "_";
  const unitPart = r.unit !== null ? String(r.unit) : "_";
  return modePart + ":" + actionPart + ":" + subTypePart + ":" + unitPart;
}

function parseSingleRow(row) {
  if (!Array.isArray(row)) return null;
  const ctx = Array.isArray(row[0]) ? row[0] : [];
  const action = toFiniteNumber(ctx[1]);
  if (action === null) return null;

  const limit = toFiniteNumber(row[5]);
  const remaining = toFiniteNumber(row[4]);
  let usedPct = toFiniteNumber(row[2]);

  if (usedPct === null) {
    if (
      limit !== null &&
      limit > 0 &&
      remaining !== null &&
      remaining >= 0 &&
      remaining <= limit
    ) {
      usedPct = ((limit - remaining) / limit) * 100;
    } else {
      return null;
    }
  } else if (usedPct < 0 || usedPct > 100) {
    return null;
  }

  usedPct = Math.max(0, Math.min(100, usedPct));

  const parsed = {
    mode: toFiniteNumber(ctx[0]),
    action,
    subType: toFiniteNumber(ctx[2]),
    unit: toFiniteNumber(row[1]),
    usedPct,
    availPct: computeAvailPct(usedPct),
    resetsAt: timestampTupleToMs(row[3]),
    remaining,
    limit
  };
  parsed.typeKey = getComputeTypeKey(parsed);
  return parsed;
}

function scoreComputeRow(r, nowMs) {
  let score = 0;
  if (r.resetsAt !== null) {
    score += 2;
    if (r.resetsAt > nowMs) score += 2;
  }
  if (r.limit !== null && r.remaining !== null) {
    score += 1;
  }
  return score;
}

function isPhysicallyWeekly(r, nowMs) {
  return r.resetsAt !== null && r.resetsAt - nowMs > WEEKLY_CERTAIN_MIN_MS;
}

function areResetsSameWindow(a, b) {
  if (a.resetsAt === null && b.resetsAt === null) return true;
  if (a.resetsAt !== null && b.resetsAt !== null) {
    return Math.abs(a.resetsAt - b.resetsAt) <= DEDUPE_RESET_TOLERANCE_MS;
  }
  return false;
}

// Safely deduplicate parallel RPC frames (ARGS_COMPUTE + ARGS_ALL) without ever
// merging two distinct time windows that happen to share the same typeKey.
function dedupeComputeRows(computeRows, nowMs) {
  const deduped = [];
  for (let i = 0; i < computeRows.length; i++) {
    const r = computeRows[i];
    let matchIndex = -1;
    for (let j = 0; j < deduped.length; j++) {
      const existing = deduped[j];
      if (r.typeKey !== null && existing.typeKey !== null) {
        if (r.typeKey === existing.typeKey && areResetsSameWindow(r, existing)) {
          matchIndex = j;
          break;
        }
      } else if (r.typeKey === null && existing.typeKey === null) {
        if (
          r.mode === existing.mode &&
          areResetsSameWindow(r, existing) &&
          Math.abs(r.usedPct - existing.usedPct) < 1e-6
        ) {
          matchIndex = j;
          break;
        }
      }
    }
    if (matchIndex === -1) {
      deduped.push(r);
    } else if (scoreComputeRow(r, nowMs) >= scoreComputeRow(deduped[matchIndex], nowMs)) {
      deduped[matchIndex] = r;
    }
  }
  return deduped;
}

function normalizeTypeMap(raw) {
  return {
    shortKey:
      raw && typeof raw.shortKey === "string" && raw.shortKey.length > 0
        ? raw.shortKey
        : null,
    weeklyKey:
      raw && typeof raw.weeklyKey === "string" && raw.weeklyKey.length > 0
        ? raw.weeklyKey
        : null,
    updatedAt: toFiniteNumber(raw && raw.updatedAt) || 0
  };
}

function classifyComputeWindows(parsedRows, nowMs, verifiedTypeMap) {
  const typeMap = normalizeTypeMap(verifiedTypeMap);
  let typeMapChanged = false;

  const computeRows = parsedRows.filter((r) => r.action === COMPUTE_ACTION);
  if (computeRows.length === 0) {
    return {
      short: null,
      weekly: null,
      computeRowCount: 0,
      typeMap,
      typeMapChanged: false
    };
  }

  const dedupedRows = dedupeComputeRows(computeRows, nowMs);

  // Count occurrences of each non-null typeKey; only batch-unique keys may
  // participate in calibration or key-based matching.
  const keyCounts = new Map();
  for (let i = 0; i < dedupedRows.length; i++) {
    const k = dedupedRows[i].typeKey;
    if (k !== null) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  const isUniqueKey = (k) => k !== null && keyCounts.get(k) === 1;

  // Invalidate any previously stored key empirically observed colliding across windows.
  if (typeMap.weeklyKey !== null && (keyCounts.get(typeMap.weeklyKey) || 0) > 1) {
    typeMap.weeklyKey = null;
    typeMapChanged = true;
  }
  if (typeMap.shortKey !== null && (keyCounts.get(typeMap.shortKey) || 0) > 1) {
    typeMap.shortKey = null;
    typeMapChanged = true;
  }

  // Physical contradiction guard: a calibrated shortKey can never have resetsAt > 6h.
  for (let i = 0; i < dedupedRows.length; i++) {
    const r = dedupedRows[i];
    if (
      typeMap.shortKey !== null &&
      r.typeKey === typeMap.shortKey &&
      isPhysicallyWeekly(r, nowMs)
    ) {
      typeMap.shortKey = null;
      typeMapChanged = true;
    }
  }

  let weeklyRow = null;
  let shortRow = null;

  // Step A1: Physical invariant (> 6h) uniquely identifies weeklyRow and self-calibrates weeklyKey.
  const physicallyWeeklyRows = dedupedRows.filter((r) => isPhysicallyWeekly(r, nowMs));
  if (physicallyWeeklyRows.length === 1) {
    weeklyRow = physicallyWeeklyRows[0];
    if (isUniqueKey(weeklyRow.typeKey)) {
      if (typeMap.weeklyKey !== weeklyRow.typeKey) {
        typeMap.weeklyKey = weeklyRow.typeKey;
        typeMapChanged = true;
      }
      if (typeMap.shortKey === weeklyRow.typeKey) {
        typeMap.shortKey = null;
        typeMapChanged = true;
      }
    }
  }

  // Step B1: If weeklyRow not yet confirmed, match via empirically verified weeklyKey.
  if (!weeklyRow && typeMap.weeklyKey !== null && isUniqueKey(typeMap.weeklyKey)) {
    for (let i = 0; i < dedupedRows.length; i++) {
      if (dedupedRows[i].typeKey === typeMap.weeklyKey) {
        weeklyRow = dedupedRows[i];
        break;
      }
    }
  }

  // Step A2: Once weeklyRow is confirmed, a sole remaining candidate fitting the
  // 5-hour physical window (null or (0, 5.5h]) is directly confirmed as shortRow.
  if (weeklyRow) {
    const shortCandidates = dedupedRows.filter(
      (r) =>
        r !== weeklyRow &&
        (r.resetsAt === null ||
          (r.resetsAt > nowMs && r.resetsAt - nowMs <= SHORT_PHYSICAL_MAX_MS))
    );
    if (shortCandidates.length === 1) {
      shortRow = shortCandidates[0];
      if (
        isUniqueKey(shortRow.typeKey) &&
        shortRow.typeKey !== typeMap.weeklyKey
      ) {
        if (typeMap.shortKey !== shortRow.typeKey) {
          typeMap.shortKey = shortRow.typeKey;
          typeMapChanged = true;
        }
      }
    }
  }

  // Step B2: If shortRow still not confirmed, match via empirically verified shortKey
  // (never accepting a record whose reset window exceeds 6h).
  if (!shortRow && typeMap.shortKey !== null && isUniqueKey(typeMap.shortKey)) {
    for (let i = 0; i < dedupedRows.length; i++) {
      const r = dedupedRows[i];
      if (r === weeklyRow) continue;
      if (r.typeKey === typeMap.shortKey) {
        if (isPhysicallyWeekly(r, nowMs)) {
          typeMap.shortKey = null;
          typeMapChanged = true;
        } else {
          shortRow = r;
        }
        break;
      }
    }
  }

  // Step C: Never sort by resetsAt, never assume unverified magic numbers, and
  // never borrow unrelated non-compute action counters.
  if (typeMapChanged) {
    typeMap.updatedAt = nowMs;
  }

  const formatWindow = (r) =>
    r
      ? {
          usedPct: r.usedPct,
          availPct: computeAvailPct(r.usedPct),
          resetsAt: r.resetsAt,
          resetsAtText: null,
          unit: r.unit,
          subType: r.subType,
          typeKey: r.typeKey
        }
      : null;

  return {
    short: formatWindow(shortRow),
    weekly: formatWindow(weeklyRow),
    computeRowCount: dedupedRows.length,
    typeMap,
    typeMapChanged
  };
}

function buildTrustedWindow(rawWin, source, nowMs, timing) {
  if (!rawWin || typeof rawWin !== "object") return null;
  const usedPct = toFiniteNumber(rawWin.usedPct);
  if (usedPct === null || usedPct < 0 || usedPct > 100) return null;

  const observedAt =
    timing && toFiniteNumber(timing.observedAt) !== null
      ? toFiniteNumber(timing.observedAt)
      : nowMs;
  const declaredAgeMs =
    timing && toFiniteNumber(timing.declaredAgeMs) !== null
      ? Math.max(0, toFiniteNumber(timing.declaredAgeMs))
      : null;
  const dataUpdatedAt =
    declaredAgeMs !== null
      ? Math.max(1, observedAt - declaredAgeMs)
      : observedAt;

  const resetsAt = toFiniteNumber(rawWin.resetsAt);
  const resetsAtText =
    typeof rawWin.resetsAtText === "string" && rawWin.resetsAtText.trim()
      ? rawWin.resetsAtText.trim()
      : null;

  return {
    usedPct,
    availPct: computeAvailPct(usedPct),
    resetsAt: resetsAt !== null && resetsAt > 0 ? Math.round(resetsAt) : null,
    resetsAtText,
    unit: toFiniteNumber(rawWin.unit),
    subType: toFiniteNumber(rawWin.subType),
    typeKey: typeof rawWin.typeKey === "string" ? rawWin.typeKey : null,
    source,
    trusted: true,
    updatedAt: dataUpdatedAt,
    observedAt,
    dataUpdatedAt,
    declaredAgeText:
      timing && typeof timing.declaredAgeText === "string" && timing.declaredAgeText.trim()
        ? timing.declaredAgeText.trim()
        : null
  };
}

const OFFICIAL_PRIORITY_WINDOW_MS = 5 * 60 * 1000;
const MAX_OFFICIAL_DATA_AGE_MS = 30 * 60 * 1000;

function getWindowObservedAt(win) {
  if (!win || typeof win !== "object") return 0;
  const obs = toFiniteNumber(win.observedAt);
  if (obs !== null && obs > 0) return obs;
  return getWindowDataTimestamp(win) || 0;
}

function getWindowFirstObservedAt(win) {
  if (!win || typeof win !== "object") return 0;
  const firstObs = toFiniteNumber(win.firstObservedAt);
  if (firstObs !== null && firstObs > 0) return firstObs;
  return getWindowObservedAt(win);
}

function withFirstObservedAt(win, fallbackObservedAt) {
  if (!win || typeof win !== "object") return win;
  const existingFirst = toFiniteNumber(win.firstObservedAt);
  if (existingFirst !== null && existingFirst > 0) {
    return Object.assign({}, win);
  }
  const firstObs = getWindowObservedAt(win) || toFiniteNumber(fallbackObservedAt) || 0;
  return firstObs > 0
    ? Object.assign({}, win, { firstObservedAt: firstObs })
    : Object.assign({}, win);
}

function getQuotaLatestObservedAt(quota) {
  if (!quota || typeof quota !== "object") return 0;
  return Math.max(
    toFiniteNumber(quota.observedAt) || 0,
    toFiniteNumber(quota.fetchedAt) || 0,
    getWindowObservedAt(quota.short),
    getWindowObservedAt(quota.weekly)
  );
}

function isOfficialWindowProtected(win, nowMs) {
  if (!isTrustedWindow(win)) return false;
  if (isWindowExpired(win, nowMs)) return false;
  if (getSourceTrustLevel(win.source) < TRUSTED_SOURCES.usage_dom) return false;
  const firstObservedAt = getWindowFirstObservedAt(win);
  const dataTs = getWindowDataTimestamp(win);
  if (firstObservedAt <= 0 || dataTs <= 0) return false;
  const obsAgeMs = Math.max(0, nowMs - firstObservedAt);
  const dataAgeMs = Math.max(0, nowMs - dataTs);
  return (
    obsAgeMs <= OFFICIAL_PRIORITY_WINDOW_MS &&
    dataAgeMs <= MAX_OFFICIAL_DATA_AGE_MS
  );
}

function hasProtectedOfficialQuota(quota, nowMs) {
  if (!quota || typeof quota !== "object") return false;
  return (
    isOfficialWindowProtected(quota.short, nowMs) &&
    isOfficialWindowProtected(quota.weekly, nowMs)
  );
}

function mergeSingleWindow(existing, incoming, nowMs, meta) {
  if (!incoming) {
    return {
      win: existing ? Object.assign({}, existing) : null,
      updated: false,
      reobserved: false
    };
  }

  const existingTrusted = isTrustedWindow(existing);
  if (!existingTrusted) {
    return {
      win: withFirstObservedAt(incoming, nowMs),
      updated: true,
      reobserved: false
    };
  }

  // Strictly reject out-of-order requests sent before the latest accepted observation,
  // even if the existing trusted window has already expired.
  const sentAt = meta && toFiniteNumber(meta.sentAt);
  const existingObservedAt = getWindowObservedAt(existing);
  if (sentAt !== null && sentAt > 0 && existingObservedAt > 0 && sentAt < existingObservedAt) {
    return { win: Object.assign({}, existing), updated: false, reobserved: false };
  }

  const existingExpired = isWindowExpired(existing, nowMs);
  const incomingExpired = isWindowExpired(incoming, nowMs);

  // Never let an already-expired observation overwrite a trusted window.
  if (incomingExpired) {
    return { win: Object.assign({}, existing), updated: false, reobserved: false };
  }

  // Always let a valid unexpired observation replace an expired window.
  if (existingExpired) {
    return {
      win: withFirstObservedAt(incoming, nowMs),
      updated: true,
      reobserved: false
    };
  }

  const existingDataTs = getWindowDataTimestamp(existing);
  const incomingDataTs = getWindowDataTimestamp(incoming);
  const incomingObservedAt =
    toFiniteNumber(incoming.observedAt) || incomingDataTs || nowMs;

  // Guard same-source usage_api against older replays and no-reset duplicates
  // erasing a recently complemented unexpired reset time within the same cycle.
  if (existing.source === "usage_api" && incoming.source === "usage_api") {
    if (incomingObservedAt < existingObservedAt) {
      return { win: Object.assign({}, existing), updated: false, reobserved: false };
    }
    const samePct = Math.abs(incoming.usedPct - existing.usedPct) < 1e-6;
    if (samePct) {
      const existingHasReset =
        typeof existing.resetsAt === "number" &&
        Number.isFinite(existing.resetsAt) &&
        existing.resetsAt > nowMs;
      const incomingHasReset =
        typeof incoming.resetsAt === "number" &&
        Number.isFinite(incoming.resetsAt) &&
        incoming.resetsAt > nowMs;

      if (existingHasReset && !incomingHasReset) {
        const sameCycle =
          existingDataTs < existing.resetsAt && incomingDataTs < existing.resetsAt;
        const sameObservationWindow =
          Math.abs(incomingObservedAt - existingObservedAt) <= OFFICIAL_PRIORITY_WINDOW_MS &&
          Math.abs(incomingDataTs - existingDataTs) <= MAX_OFFICIAL_DATA_AGE_MS;
        if (
          isOfficialWindowProtected(existing, nowMs) &&
          sameObservationWindow &&
          sameCycle
        ) {
          return {
            win: Object.assign({}, existing),
            updated: false,
            reobserved: false
          };
        }
      } else if (
        incomingObservedAt === existingObservedAt &&
        (!incomingHasReset || (existingHasReset && areResetsSameWindow(existing, incoming)))
      ) {
        return {
          win: Object.assign({}, existing),
          updated: false,
          reobserved: false
        };
      }
    }
  }

  // Complement missing reset time between the two official sources (usage_dom <-> usage_api)
  // only for the same window, same usedPct, same cycle, and valid unexpired resetsAt.
  const isCrossOfficial =
    (existing.source === "usage_dom" && incoming.source === "usage_api") ||
    (existing.source === "usage_api" && incoming.source === "usage_dom");

  if (isCrossOfficial && Math.abs(incoming.usedPct - existing.usedPct) < 1e-6) {
    const existingHasReset =
      typeof existing.resetsAt === "number" &&
      Number.isFinite(existing.resetsAt) &&
      existing.resetsAt > nowMs;
    const incomingHasReset =
      typeof incoming.resetsAt === "number" &&
      Number.isFinite(incoming.resetsAt) &&
      incoming.resetsAt > nowMs;

    if (existingHasReset !== incomingHasReset) {
      const existingProtected = isOfficialWindowProtected(existing, nowMs);
      const incomingFresh =
        isTrustedWindow(incoming) &&
        Math.max(0, nowMs - incomingObservedAt) <= OFFICIAL_PRIORITY_WINDOW_MS &&
        Math.max(0, nowMs - incomingDataTs) <= MAX_OFFICIAL_DATA_AGE_MS;
      const sameObservationWindow =
        Math.abs(incomingObservedAt - existingObservedAt) <= OFFICIAL_PRIORITY_WINDOW_MS &&
        Math.abs(incomingDataTs - existingDataTs) <= MAX_OFFICIAL_DATA_AGE_MS;

      if (existingHasReset && !incomingHasReset) {
        if (
          (existingProtected && sameObservationWindow) ||
          incomingObservedAt < existingObservedAt ||
          incomingDataTs + STALE_TIME_TOLERANCE_MS < existingDataTs
        ) {
          return {
            win: Object.assign({}, existing),
            updated: false,
            reobserved: false
          };
        }
      } else if (incomingHasReset && !existingHasReset) {
        const cycleConsistent =
          existingDataTs < incoming.resetsAt && incomingDataTs < incoming.resetsAt;
        if (existingProtected && incomingFresh && sameObservationWindow && cycleConsistent) {
          const preservedFirstObs = getWindowFirstObservedAt(existing);
          const nextObservedAt = Math.max(existingObservedAt, incomingObservedAt);
          return {
            win: Object.assign({}, existing, {
              resetsAt: incoming.resetsAt,
              resetsAtText: incoming.resetsAtText || existing.resetsAtText || null,
              observedAt: nextObservedAt,
              firstObservedAt: preservedFirstObs || nextObservedAt
            }),
            updated: true,
            reobserved: false
          };
        }
      }
    } else if (
      existingHasReset &&
      incomingHasReset &&
      areResetsSameWindow(existing, incoming) &&
      incomingObservedAt < existingObservedAt
    ) {
      return {
        win: Object.assign({}, existing),
        updated: false,
        reobserved: false
      };
    }
  }

  // Guard against repeatedly observing the same unrefreshed /usage DOM
  // advancing dataUpdatedAt or restarting the official priority window.
  // Advance observedAt for stale-request ordering while keeping earliest firstObservedAt.
  if (incoming.source === "usage_dom" && existing.source === "usage_dom") {
    const samePct = Math.abs(incoming.usedPct - existing.usedPct) < 1e-6;
    const sameReset =
      areResetsSameWindow(incoming, existing) &&
      (incoming.resetsAtText || null) === (existing.resetsAtText || null);
    if (samePct && sameReset) {
      const sameDeclaredLabel =
        (incoming.declaredAgeText || null) === (existing.declaredAgeText || null);
      const noMeaningfulAdvance = incomingDataTs <= existingDataTs + 65 * 1000;
      if (sameDeclaredLabel || noMeaningfulAdvance) {
        const preservedFirstObs = getWindowFirstObservedAt(existing);
        const nextObservedAt = Math.max(existingObservedAt, incomingObservedAt);
        return {
          win: Object.assign({}, existing, {
            observedAt: nextObservedAt,
            firstObservedAt: preservedFirstObs || nextObservedAt
          }),
          updated: false,
          reobserved: true
        };
      }
    }
  }

  const existingTrust = getSourceTrustLevel(existing.source);
  const incomingTrust = getSourceTrustLevel(incoming.source);

  // Higher-trust official calibration sources take precedence over auxiliary
  // compute sources (which lack server data timestamps) regardless of arrival order
  // while within the official priority window (measured from firstObservedAt).
  if (existingTrust > incomingTrust) {
    if (isOfficialWindowProtected(existing, nowMs)) {
      return { win: Object.assign({}, existing), updated: false, reobserved: false };
    }
  } else if (incomingTrust > existingTrust) {
    const obsAgeMs = Math.max(0, nowMs - incomingObservedAt);
    const dataAgeMs = Math.max(0, nowMs - incomingDataTs);
    if (
      obsAgeMs <= OFFICIAL_PRIORITY_WINDOW_MS &&
      dataAgeMs <= MAX_OFFICIAL_DATA_AGE_MS &&
      incomingObservedAt + STALE_TIME_TOLERANCE_MS >= existingObservedAt
    ) {
      return {
        win: withFirstObservedAt(incoming, incomingObservedAt),
        updated: true,
        reobserved: false
      };
    }
  }

  // Same-tier sources (or after the official priority window expires): compare data timestamps.
  if (incomingDataTs + STALE_TIME_TOLERANCE_MS < existingDataTs) {
    return { win: Object.assign({}, existing), updated: false, reobserved: false };
  }

  return {
    win: withFirstObservedAt(incoming, incomingObservedAt),
    updated: true,
    reobserved: false
  };
}

function computeSyncScope(shortUpdated, weeklyUpdated) {
  if (shortUpdated && weeklyUpdated) return "both";
  if (shortUpdated) return "short_only";
  if (weeklyUpdated) return "weekly_only";
  return "none";
}

function mergeAccountQuota(prevQuota, rawRows, meta, nowMs, verifiedTypeMap) {
  const rawList = Array.isArray(rawRows) ? rawRows : [];
  const parsed = rawList.map(parseSingleRow).filter(Boolean);
  const compute = classifyComputeWindows(parsed, nowMs, verifiedTypeMap);

  const sourceTag = String((meta && meta.source) || "poll");
  const isPassiveSniff = sourceTag === "sniff" || sourceTag === "sniff_boot";
  const windowSource = isPassiveSniff ? "compute_sniff" : "compute_rpc";

  const sentAt = meta && toFiniteNumber(meta.sentAt);
  const timing = {
    observedAt: nowMs,
    declaredAgeMs: null,
    declaredAgeText: null
  };

  const incomingShort = compute.short
    ? buildTrustedWindow(compute.short, windowSource, nowMs, timing)
    : null;
  const incomingWeekly = compute.weekly
    ? buildTrustedWindow(compute.weekly, windowSource, nowMs, timing)
    : null;

  // Empty or unidentifiable response:
  // - Passive sniff frames without verifiable compute windows are silently ignored.
  // - Active RPCs distinguish empty_data vs unclassified_quota and never overwrite cache.
  if (incomingShort === null && incomingWeekly === null) {
    if (isPassiveSniff) {
      return {
        ignored: true,
        emptyResponse: false,
        reason: null,
        quota: prevQuota || null,
        typeMap: compute.typeMap,
        typeMapChanged: compute.typeMapChanged
      };
    }

    const reason = rawList.length === 0 ? "empty_data" : "unclassified_quota";
    // Ignore stale active RPC errors sent before a newer successful observation/sync,
    // and ignore empty/unclassified auxiliary polls while both official windows remain protected.
    const prevLatestSeen = getQuotaLatestObservedAt(prevQuota);
    const isStaleRequest =
      sentAt !== null && sentAt > 0 && prevLatestSeen > 0 && sentAt < prevLatestSeen;
    if (prevQuota && (isStaleRequest || hasProtectedOfficialQuota(prevQuota, nowMs))) {
      return {
        ignored: true,
        emptyResponse: false,
        reason: null,
        quota: prevQuota,
        typeMap: compute.typeMap,
        typeMapChanged: compute.typeMapChanged
      };
    }

    const preserved = prevQuota
      ? Object.assign({}, prevQuota, {
          error: reason,
          lastErrorAt: nowMs
        })
      : null;
    return {
      ignored: false,
      emptyResponse: true,
      reason,
      quota: preserved,
      typeMap: compute.typeMap,
      typeMapChanged: compute.typeMapChanged
    };
  }

  const shortMerge = mergeSingleWindow(
    prevQuota && prevQuota.short,
    incomingShort,
    nowMs,
    meta
  );
  const weeklyMerge = mergeSingleWindow(
    prevQuota && prevQuota.weekly,
    incomingWeekly,
    nowMs,
    meta
  );

  // If every candidate window was rejected as stale/expired, ignore without altering cache.
  if (!shortMerge.updated && !weeklyMerge.updated) {
    return {
      ignored: true,
      emptyResponse: false,
      reason: null,
      quota: prevQuota || null,
      typeMap: compute.typeMap,
      typeMapChanged: compute.typeMapChanged
    };
  }

  const updatedTimestamps = [];
  if (shortMerge.updated && shortMerge.win) {
    updatedTimestamps.push(getWindowDataTimestamp(shortMerge.win));
  }
  if (weeklyMerge.updated && weeklyMerge.win) {
    updatedTimestamps.push(getWindowDataTimestamp(weeklyMerge.win));
  }
  const latestDataTs =
    updatedTimestamps.length > 0 ? Math.max.apply(null, updatedTimestamps) : nowMs;
  const prevFetchedAt = prevQuota ? toFiniteNumber(prevQuota.fetchedAt) || 0 : 0;

  return {
    ignored: false,
    emptyResponse: false,
    reason: null,
    typeMap: compute.typeMap,
    typeMapChanged: compute.typeMapChanged,
    quota: {
      authuser: Number((meta && meta.authuser) || 0),
      authPrefix: String((meta && meta.authPrefix) || ""),
      short: shortMerge.win,
      weekly: weeklyMerge.win,
      kind: "compute",
      source: windowSource,
      lastSyncScope: computeSyncScope(shortMerge.updated, weeklyMerge.updated),
      fetchedAt: Math.max(prevFetchedAt, latestDataTs),
      observedAt: nowMs,
      error: null
    }
  };
}

function mergeUsageCalibration(prevQuota, payload, nowMs) {
  const source =
    payload && payload.source === "usage_api" ? "usage_api" : "usage_dom";
  const observedAt = toFiniteNumber(payload && payload.observedAt) || nowMs;
  const declaredAgeMs = toFiniteNumber(payload && payload.declaredAgeMs);
  const declaredAgeText =
    payload && typeof payload.declaredAgeText === "string"
      ? payload.declaredAgeText.trim()
      : null;

  const timing = {
    observedAt,
    declaredAgeMs: declaredAgeMs !== null && declaredAgeMs >= 0 ? declaredAgeMs : null,
    declaredAgeText
  };

  const incomingShort = buildTrustedWindow(
    payload && payload.short,
    source,
    nowMs,
    timing
  );
  const incomingWeekly = buildTrustedWindow(
    payload && payload.weekly,
    source,
    nowMs,
    timing
  );

  if (!incomingShort && !incomingWeekly) {
    return {
      ignored: true,
      quota: prevQuota || null
    };
  }

  const shortMerge = mergeSingleWindow(
    prevQuota && prevQuota.short,
    incomingShort,
    nowMs,
    null
  );
  const weeklyMerge = mergeSingleWindow(
    prevQuota && prevQuota.weekly,
    incomingWeekly,
    nowMs,
    null
  );

  const anyUpdated = shortMerge.updated || weeklyMerge.updated;
  const anyReobserved = shortMerge.reobserved || weeklyMerge.reobserved;

  if (!anyUpdated && !anyReobserved) {
    return {
      ignored: true,
      quota: prevQuota || null
    };
  }

  const prevFetchedAt = prevQuota ? toFiniteNumber(prevQuota.fetchedAt) || 0 : 0;
  let nextFetchedAt = prevFetchedAt;
  if (anyUpdated) {
    const timestamps = [];
    if (shortMerge.updated && shortMerge.win) {
      timestamps.push(getWindowDataTimestamp(shortMerge.win));
    }
    if (weeklyMerge.updated && weeklyMerge.win) {
      timestamps.push(getWindowDataTimestamp(weeklyMerge.win));
    }
    if (timestamps.length > 0) {
      nextFetchedAt = Math.max(prevFetchedAt, Math.max.apply(null, timestamps));
    }
  } else if (prevFetchedAt === 0) {
    const timestamps = [];
    if (shortMerge.win && isTrustedWindow(shortMerge.win)) {
      timestamps.push(getWindowDataTimestamp(shortMerge.win));
    }
    if (weeklyMerge.win && isTrustedWindow(weeklyMerge.win)) {
      timestamps.push(getWindowDataTimestamp(weeklyMerge.win));
    }
    if (timestamps.length > 0) {
      nextFetchedAt = Math.max.apply(null, timestamps);
    }
  }

  const nextScope = anyUpdated
    ? computeSyncScope(shortMerge.updated, weeklyMerge.updated)
    : (prevQuota && prevQuota.lastSyncScope) ||
      computeSyncScope(shortMerge.reobserved, weeklyMerge.reobserved);

  return {
    ignored: false,
    reobservedOnly: !anyUpdated && anyReobserved,
    quota: {
      authuser: Number((payload && payload.authuser) || 0),
      authPrefix: String((payload && payload.authPrefix) || ""),
      short: shortMerge.win,
      weekly: weeklyMerge.win,
      kind: "usage",
      source,
      lastSyncScope: nextScope,
      fetchedAt: nextFetchedAt,
      observedAt,
      error: null
    }
  };
}

// ---- Alarms & Tab refresh -------------------------------------------------
async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  }
}

async function requestTabsQuotaRefresh() {
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    if (!tabs || tabs.length === 0) return;
    const sorted = tabs.slice().sort((a, b) => Number(b.active) - Number(a.active));
    for (let i = 0; i < sorted.length; i++) {
      const tab = sorted[i];
      if (!tab.id) continue;
      try {
        await chrome.tabs.sendMessage(tab.id, { type: "trigger_quota_fetch" });
        return;
      } catch (_) {}
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === ALARM_NAME) {
    requestTabsQuotaRefresh();
  }
});

// ---- Runtime messaging ----------------------------------------------------
let quotaMutationQueue = Promise.resolve();

function enqueueQuotaMutation(task) {
  const run = quotaMutationQueue.then(task, task);
  quotaMutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  if (msg.type === "open_usage_tab") {
    (async () => {
      const url = String(msg.url || "https://gemini.google.com/usage");
      const createProps = { url, active: true };
      if (sender && sender.tab && typeof sender.tab.index === "number") {
        createProps.index = sender.tab.index + 1;
        if (sender.tab.id) createProps.openerTabId = sender.tab.id;
      }
      await chrome.tabs.create(createProps);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "usage_calibration") {
    const nowMs = Date.now();
    enqueueQuotaMutation(async () => {
      const authKey = String(msg.authuser || 0);
      const allQuotas = await getStorage(STORAGE_KEYS.QUOTA_BY_ACCOUNT, {});
      const prev = allQuotas[authKey] || null;
      const result = mergeUsageCalibration(prev, msg, nowMs);

      if (result.ignored) {
        return { ok: true, ignored: true, quota: result.quota };
      }

      allQuotas[authKey] = result.quota;
      await chrome.storage.local.set({
        [STORAGE_KEYS.QUOTA_BY_ACCOUNT]: allQuotas
      });
      return {
        ok: true,
        reobservedOnly: Boolean(result.reobservedOnly),
        quota: result.quota
      };
    }).then(
      (res) => sendResponse(res),
      (err) =>
        sendResponse({
          ok: false,
          error: String((err && err.message) || err || "storage_error")
        })
    );
    return true;
  }

  if (msg.type === "quota_rows") {
    const nowMs = Date.now();
    enqueueQuotaMutation(async () => {
      const authKey = String(msg.authuser || 0);
      const allQuotas = await getStorage(STORAGE_KEYS.QUOTA_BY_ACCOUNT, {});
      const allTypeMaps = await getStorage(
        STORAGE_KEYS.VERIFIED_TYPE_MAP_BY_ACCOUNT,
        {}
      );
      const prev = allQuotas[authKey] || null;
      const accountTypeMap = allTypeMaps[authKey] || null;

      const result = mergeAccountQuota(
        prev,
        msg.rows,
        {
          authuser: msg.authuser || 0,
          authPrefix: msg.authPrefix || "",
          complete: msg.complete,
          source: msg.source || "tab",
          sentAt: msg.sentAt
        },
        nowMs,
        accountTypeMap
      );

      const updates = {};
      if (result.typeMapChanged) {
        allTypeMaps[authKey] = result.typeMap;
        updates[STORAGE_KEYS.VERIFIED_TYPE_MAP_BY_ACCOUNT] = allTypeMaps;
      }

      if (result.ignored) {
        if (Object.keys(updates).length > 0) {
          await chrome.storage.local.set(updates);
        }
        return {
          ok: true,
          ignored: true,
          quota: result.quota
        };
      }

      if (result.emptyResponse) {
        if (result.quota) {
          allQuotas[authKey] = result.quota;
          updates[STORAGE_KEYS.QUOTA_BY_ACCOUNT] = allQuotas;
        }
        if (Object.keys(updates).length > 0) {
          await chrome.storage.local.set(updates);
        }
        return {
          ok: false,
          reason: result.reason || "empty_data",
          quota: result.quota
        };
      }

      allQuotas[authKey] = result.quota;
      updates[STORAGE_KEYS.QUOTA_BY_ACCOUNT] = allQuotas;
      await chrome.storage.local.set(updates);
      return { ok: true, quota: result.quota };
    }).then(
      (res) => sendResponse(res),
      (err) =>
        sendResponse({
          ok: false,
          error: String((err && err.message) || err || "storage_error")
        })
    );
    return true;
  }

  if (msg.type === "quota_error") {
    const nowMs = Date.now();
    enqueueQuotaMutation(async () => {
      const authKey = String(msg.authuser || 0);
      const allQuotas = await getStorage(STORAGE_KEYS.QUOTA_BY_ACCOUNT, {});
      const prev = allQuotas[authKey] || null;
      const sentAt = toFiniteNumber(msg.sentAt);
      if (prev) {
        // Ignore stale error reports from requests initiated before newer successful data.
        const prevObserved = getQuotaLatestObservedAt(prev);
        if (sentAt !== null && sentAt > 0 && prevObserved > 0 && sentAt < prevObserved) {
          return { ok: true, ignored: true, quota: prev };
        }
        allQuotas[authKey] = Object.assign({}, prev, {
          error: String(msg.error || "fetch_failed"),
          lastErrorAt: nowMs
        });
        await chrome.storage.local.set({
          [STORAGE_KEYS.QUOTA_BY_ACCOUNT]: allQuotas
        });
      }
      return { ok: true, quota: allQuotas[authKey] || null };
    }).then(
      (res) => sendResponse(res),
      (err) =>
        sendResponse({
          ok: false,
          error: String((err && err.message) || err || "storage_error")
        })
    );
    return true;
  }

  if (msg.type === "get_state") {
    (async () => {
      const allQuotas = await getStorage(STORAGE_KEYS.QUOTA_BY_ACCOUNT, {});
      const ballPosition = await getStorage(STORAGE_KEYS.BALL_POSITION, null);
      const authKey = String(msg.authuser !== undefined ? msg.authuser : 0);
      sendResponse({
        ok: true,
        quota: allQuotas[authKey] || null,
        ballPosition
      });
    })();
    return true;
  }

  if (msg.type === "save_position") {
    (async () => {
      await chrome.storage.local.set({
        [STORAGE_KEYS.BALL_POSITION]: msg.ballPosition || null
      });
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});

ensureAlarm();
