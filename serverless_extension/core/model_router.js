/**
 * SkyDiveLite Serverless — Zero-Wait 2-Tier Model Router
 *
 * Dependency-free ESM planner router cascading across Tier 1 (high-capability)
 * and Tier 2 (high-quota) Gemini REST models with zero backoff delay and
 * chrome.storage.session-backed cooldowns.
 */

export const COOLDOWN_STORAGE_KEY = "hf_model_cooldowns_v1";
export const ALIAS_STORAGE_KEY = "hf_live_model_aliases_v1";
export const ALIAS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const RPM_COOLDOWN_MS = 65_000;
export const TRANSIENT_COOLDOWN_MS = 65_000;
export const UNAVAILABLE_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
export const FALLBACK_DAILY_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12 hours
export const DEFAULT_PLANNER_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 350;

export const PLANNER_MODELS = Object.freeze([
  // Tier 1 — 20 RPD / 5 RPM each (explicitly excludes gemini-4-neon at 0/0 quota)
  Object.freeze({ id: "gemini-helium", tier: 1, rpd: 20, rpm: 5 }),
  Object.freeze({ id: "gemini-4-hydrogen", tier: 1, rpd: 20, rpm: 5 }),
  Object.freeze({ id: "gemini-3.8-flash", tier: 1, rpd: 20, rpm: 5 }),
  Object.freeze({ id: "gemini-3.6-flash", tier: 1, rpd: 20, rpm: 5 }),
  // Tier 2 — 500 RPD / 15 RPM each
  Object.freeze({ id: "gemini-3.5-flash-lite", tier: 2, rpd: 500, rpm: 15 }),
  Object.freeze({ id: "gemini-3.1-flash-lite", tier: 2, rpd: 500, rpm: 15 }),
]);

/** In-memory cooldown map: modelId -> { cooldownUntil: number, reason: string } */
let cooldownMap = new Map();
let cooldownsLoadedFromStorage = false;
/** In-memory live alias cache: { fetchedAt: number, aliases: { origId -> resolvedId }, liveIds: string[] } */
let aliasCache = { fetchedAt: 0, aliases: {}, liveIds: [] };

function hasSessionStorage() {
  return (
    typeof chrome !== "undefined" &&
    Boolean(chrome.storage?.session?.get) &&
    Boolean(chrome.storage?.session?.set)
  );
}

async function loadAliasCache() {
  if (!hasSessionStorage()) return;
  try {
    const res = await chrome.storage.session.get(ALIAS_STORAGE_KEY);
    const stored = res?.[ALIAS_STORAGE_KEY];
    if (stored && typeof stored === "object" && Number.isFinite(Number(stored.fetchedAt))) {
      aliasCache = {
        fetchedAt: Number(stored.fetchedAt),
        aliases: stored.aliases && typeof stored.aliases === "object" ? { ...stored.aliases } : {},
        liveIds: Array.isArray(stored.liveIds) ? stored.liveIds.slice() : [],
      };
    }
  } catch {
    // Keep existing in-memory alias cache
  }
}

async function persistAliasCache() {
  if (!hasSessionStorage()) return;
  try {
    await chrome.storage.session.set({ [ALIAS_STORAGE_KEY]: aliasCache });
  } catch {
    // Ignore storage failures
  }
}

/**
 * One-time live model list lookup (`GET /v1beta/models`) to auto-heal 404 model IDs
 * (e.g., gemini-helium -> gemini-helium-preview) with a 6-hour session cache.
 */
export async function resolveLiveModelId(originalId, apiKey, fetchImpl = fetch, nowMs = Date.now()) {
  await loadAliasCache();
  if (aliasCache.aliases && aliasCache.aliases[originalId] && nowMs - aliasCache.fetchedAt < ALIAS_TTL_MS) {
    return aliasCache.aliases[originalId];
  }

  let liveIds = aliasCache.liveIds;
  const cacheFresh = aliasCache.fetchedAt > 0 && nowMs - aliasCache.fetchedAt < ALIAS_TTL_MS && liveIds.length > 0;
  if (!cacheFresh) {
    try {
      const res = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models", {
        method: "GET",
        headers: { "x-goog-api-key": String(apiKey || "").trim() },
      });
      if (!res || !res.ok) return null;
      const text = typeof res.text === "function" ? await res.text() : "";
      const data = text ? JSON.parse(text) : {};
      const models = Array.isArray(data?.models) ? data.models : [];
      liveIds = models
        .filter(
          (m) =>
            m &&
            typeof m.name === "string" &&
            (!Array.isArray(m.supportedGenerationMethods) ||
              m.supportedGenerationMethods.includes("generateContent"))
        )
        .map((m) => m.name.replace(/^models\//i, "").trim())
        .filter(Boolean);
      aliasCache = { fetchedAt: nowMs, aliases: { ...(aliasCache.aliases || {}) }, liveIds };
      await persistAliasCache();
    } catch {
      return null;
    }
  }

  const origLower = String(originalId || "").toLowerCase();
  const candidates = liveIds.filter((id) => {
    const low = id.toLowerCase();
    return low !== origLower && low.startsWith(origLower);
  });
  if (candidates.length === 0) return null;
  // Prefer preview/latest exact-prefix match, then shortest version suffix
  candidates.sort((a, b) => {
    const ap = /preview|latest/i.test(a) ? 0 : 1;
    const bp = /preview|latest/i.test(b) ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return a.length - b.length;
  });
  const resolved = candidates[0];
  aliasCache.aliases[originalId] = resolved;
  await persistAliasCache();
  console.info(`[HandsFree ModelRouter] Resolved alias ${originalId} -> ${resolved}`);
  return resolved;
}

async function loadCooldowns() {
  if (!hasSessionStorage()) return;
  try {
    const res = await chrome.storage.session.get(COOLDOWN_STORAGE_KEY);
    const stored = res?.[COOLDOWN_STORAGE_KEY];
    if (stored && typeof stored === "object") {
      const next = new Map();
      for (const [modelId, entry] of Object.entries(stored)) {
        if (entry && Number.isFinite(Number(entry.cooldownUntil))) {
          next.set(modelId, {
            cooldownUntil: Number(entry.cooldownUntil),
            reason: String(entry.reason || "unknown"),
          });
        }
      }
      cooldownMap = next;
    }
    cooldownsLoadedFromStorage = true;
  } catch {
    // Keep existing in-memory cooldowns on storage error
  }
}

async function persistCooldowns() {
  if (!hasSessionStorage()) return;
  const obj = {};
  for (const [modelId, entry] of cooldownMap.entries()) {
    obj[modelId] = {
      cooldownUntil: entry.cooldownUntil,
      reason: entry.reason,
    };
  }
  try {
    await chrome.storage.session.set({ [COOLDOWN_STORAGE_KEY]: obj });
  } catch {
    // Safe ignore in constrained environments
  }
}

/**
 * Compute epoch ms of the next 00:00:00 in America/Los_Angeles (Pacific Time).
 * Falls back to nowMs + 12h if Intl timeZone calculations are unavailable.
 */
export function getNextPacificMidnightMs(nowMs = Date.now()) {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value])
    );
    const ptHour = Number(parts.hour) % 24;
    const ptMin = Number(parts.minute) || 0;
    const ptSec = Number(parts.second) || 0;
    const elapsedTodaySec = ptHour * 3600 + ptMin * 60 + ptSec;
    const remainingSec = Math.max(60, 24 * 3600 - elapsedTodaySec);
    // Add a small 60s safety margin past midnight so quota resets before re-trying
    return nowMs + (remainingSec + 60) * 1000;
  } catch {
    return nowMs + FALLBACK_DAILY_COOLDOWN_MS;
  }
}

/**
 * Deterministically classify HTTP/network failures for cooldown & failover rules.
 */
export function classifyModelError(status, bodyText = "", err = null) {
  const code = Number(status) || 0;
  const body = String(bodyText || "");
  const errMsg = String(err?.message || "");
  const combined = `${body} ${errMsg}`;

  if (
    code === 401 ||
    code === 403 ||
    /API_KEY_INVALID|invalid api key|unauthorized|permission_denied/i.test(body)
  ) {
    return { kind: "auth_error", isThinkingConfigError: false };
  }

  if (code === 429) {
    const isDaily = /per[\s_-]*day|PerDay|daily|\brpd\b|requestsperday/i.test(body);
    return { kind: isDaily ? "daily_quota" : "rpm_quota", isThinkingConfigError: false };
  }

  if (code === 404 || /NOT_FOUND|unsupported model|model.*not found/i.test(body)) {
    return { kind: "model_unavailable", isThinkingConfigError: false };
  }

  if (code === 400) {
    const isThinkingConfigError = /thinkingConfig|thinkingLevel|thinking_level|thinking_config/i.test(body);
    return { kind: "bad_request", isThinkingConfigError };
  }

  if (
    code === 500 ||
    code === 502 ||
    code === 503 ||
    code === 504 ||
    err?.name === "AbortError" ||
    /timeout|aborted|network|fetch failed|ECONNRESET|ENOTFOUND/i.test(combined)
  ) {
    return { kind: "transient", isThinkingConfigError: false };
  }

  return { kind: "transient", isThinkingConfigError: false };
}

function getCooldownUntilForError(kind, nowMs) {
  if (kind === "daily_quota") return getNextPacificMidnightMs(nowMs);
  if (kind === "rpm_quota") return nowMs + RPM_COOLDOWN_MS;
  if (kind === "model_unavailable") return nowMs + UNAVAILABLE_COOLDOWN_MS;
  if (kind === "transient") return nowMs + TRANSIENT_COOLDOWN_MS;
  return 0;
}

/**
 * Normalize thinkingLevel for model-specific compatibility.
 * Never sends "minimal" to gemini-4-hydrogen (normalizes to "LOW").
 */
export function normalizeThinkingLevelForModel(modelId, thinkingLevel) {
  if (!thinkingLevel) return null;
  const raw = String(thinkingLevel).trim().toLowerCase();
  if (!raw) return null;
  if (modelId === "gemini-4-hydrogen" && raw === "minimal") {
    return "LOW";
  }
  const upper = raw.toUpperCase();
  if (upper === "MINIMAL" || upper === "LOW" || upper === "MEDIUM" || upper === "HIGH") {
    return upper;
  }
  return null;
}

export function buildPlannerEndpointUrl(modelId) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
}

/**
 * Build a clean Gemini REST payload with zero deprecated sampling parameters
 * (no temperature, top_p, or top_k).
 */
export function buildPlannerRequestBody({
  modelId,
  contents,
  systemInstruction = null,
  tools = null,
  responseMimeType = null,
  responseSchema = null,
  thinkingLevel = null,
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
  omitThinkingConfig = false,
} = {}) {
  const body = {
    contents: Array.isArray(contents) ? contents : [{ role: "user", parts: [{ text: String(contents || "") }] }],
  };

  if (systemInstruction) {
    body.systemInstruction =
      typeof systemInstruction === "string"
        ? { parts: [{ text: systemInstruction }] }
        : systemInstruction;
  }

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
  }

  const generationConfig = {};
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }
  if (responseSchema) {
    generationConfig.responseSchema = responseSchema;
  }
  if (Number.isFinite(Number(maxOutputTokens)) && Number(maxOutputTokens) > 0) {
    generationConfig.maxOutputTokens = Math.round(Number(maxOutputTokens));
  }
  if (!omitThinkingConfig && thinkingLevel) {
    const normalized = normalizeThinkingLevelForModel(modelId, thinkingLevel);
    if (normalized) {
      generationConfig.thinkingConfig = { thinkingLevel: normalized };
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

function extractTextAndCalls(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    return { text: "", functionCalls: [] };
  }
  const textParts = [];
  const functionCalls = [];
  for (const part of parts) {
    if (part?.thought) continue;
    if (typeof part?.text === "string" && part.text.length > 0) {
      textParts.push(part.text);
    }
    if (part?.functionCall) {
      functionCalls.push(part.functionCall);
    }
  }
  return {
    text: textParts.join(""),
    functionCalls,
  };
}

/**
 * Call the 2-tier Gemini planner cascade with zero-wait failover.
 */
export async function callPlannerModel({
  apiKey,
  contents,
  systemInstruction = null,
  tools = null,
  responseMimeType = null,
  responseSchema = null,
  thinkingLevel = null,
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
  startTier = 1,
  allowTier2 = true,
  allowTier1Fallback = false,
  timeoutMs = DEFAULT_PLANNER_TIMEOUT_MS,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  const key = String(apiKey || "").trim();
  const attempts = [];
  if (!key) {
    return {
      ok: false,
      errorCode: "AUTH_ERROR",
      message: "Gemini API key is invalid or unauthorized.",
      attempts,
    };
  }

  await loadCooldowns();
  await loadAliasCache();

  const tier1Models = PLANNER_MODELS.filter((m) => m.tier === 1);
  const tier2Models = PLANNER_MODELS.filter((m) => m.tier === 2);
  const candidates =
    Number(startTier) === 2
      ? allowTier1Fallback
        ? [...tier2Models, ...tier1Models]
        : tier2Models
      : allowTier2
        ? [...tier1Models, ...tier2Models]
        : tier1Models;

  let tier1Failures = 0;
  let aliasLookupAttempted = false;

  for (const entry of candidates) {
    const baseModelId = entry.id;
    let activeModelId =
      aliasCache.fetchedAt > 0 &&
      now() - aliasCache.fetchedAt < ALIAS_TTL_MS &&
      aliasCache.aliases?.[baseModelId]
        ? aliasCache.aliases[baseModelId]
        : baseModelId;
    const nowMs = now();
    const cd = cooldownMap.get(baseModelId);
    if (cd && cd.cooldownUntil > nowMs) {
      if (entry.tier === 1) tier1Failures += 1;
      attempts.push({
        model: activeModelId,
        tier: entry.tier,
        skipped: true,
        reason: cd.reason,
        cooldownRemainingMs: cd.cooldownUntil - nowMs,
      });
      continue;
    }

    // Explicit low-latency thinking cap per tier when caller did not specify one.
    const effectiveThinkingLevel =
      thinkingLevel !== null && thinkingLevel !== undefined && String(thinkingLevel).trim()
        ? thinkingLevel
        : entry.tier === 2
          ? "MINIMAL"
          : "LOW";

    let omitThinkingConfig = false;
    let retriedWithAlias = false;
    for (let tryIdx = 0; tryIdx < 3; tryIdx += 1) {
      const url = buildPlannerEndpointUrl(activeModelId);
      const reqBody = buildPlannerRequestBody({
        modelId: activeModelId,
        contents,
        systemInstruction,
        tools,
        responseMimeType,
        responseSchema,
        thinkingLevel: effectiveThinkingLevel,
        maxOutputTokens,
        omitThinkingConfig,
      });

      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timerId =
        controller && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : null;

      let res = null;
      let rawText = "";
      let fetchErr = null;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify(reqBody),
          signal: controller?.signal,
        });
        rawText = typeof res?.text === "function" ? await res.text() : "";
      } catch (err) {
        fetchErr = err;
      } finally {
        if (timerId !== null) clearTimeout(timerId);
      }

      if (res && res.ok) {
        let data = {};
        try {
          data = rawText ? JSON.parse(rawText) : {};
        } catch {
          data = {};
        }
        const { text, functionCalls } = extractTextAndCalls(data);
        attempts.push({ model: activeModelId, tier: entry.tier, ok: true, status: res.status || 200 });
        if (Number(startTier) === 1 && entry.tier === 2 && tier1Failures > 0) {
          console.info(
            `[HandsFree ModelRouter] Fallback Tier 1 -> Tier 2 (tier1Failures=${tier1Failures}, chosen=${activeModelId})`
          );
        }
        return {
          ok: true,
          model: activeModelId,
          tier: entry.tier,
          data,
          text,
          functionCalls,
          attempts,
        };
      }

      const status = res?.status || 0;
      const classified = classifyModelError(status, rawText, fetchErr);
      const detail = String(rawText || fetchErr?.message || "").replace(/\s+/g, " ").slice(0, 140);
      console.warn("[HandsFree ModelRouter]", {
        model: activeModelId,
        tier: entry.tier,
        status,
        errorType: classified.kind,
        detail,
      });
      attempts.push({
        model: activeModelId,
        tier: entry.tier,
        ok: false,
        status,
        reason: classified.kind,
        retriedWithoutThinking: omitThinkingConfig || undefined,
        retriedWithAlias: retriedWithAlias || undefined,
      });

      if (classified.kind === "auth_error") {
        // Fail fast immediately; do NOT loop remaining models or mark quota cooldowns
        return {
          ok: false,
          errorCode: "AUTH_ERROR",
          message: "Gemini API key is invalid or unauthorized.",
          attempts,
        };
      }

      if (
        classified.kind === "bad_request" &&
        classified.isThinkingConfigError &&
        !omitThinkingConfig &&
        Boolean(reqBody.generationConfig?.thinkingConfig)
      ) {
        // Retry once on the same model without thinkingConfig
        omitThinkingConfig = true;
        continue;
      }

      // One-time 404 live model-ID auto-heal before applying 6h cooldown
      if (classified.kind === "model_unavailable" && !retriedWithAlias && !aliasLookupAttempted) {
        aliasLookupAttempted = true;
        const resolved = await resolveLiveModelId(baseModelId, key, fetchImpl, now());
        if (resolved && resolved !== activeModelId) {
          activeModelId = resolved;
          retriedWithAlias = true;
          continue;
        }
      }

      if (entry.tier === 1) tier1Failures += 1;
      const cooldownUntil = getCooldownUntilForError(classified.kind, now());
      if (cooldownUntil > 0) {
        cooldownMap.set(baseModelId, { cooldownUntil, reason: classified.kind });
        await persistCooldowns();
      }
      break; // Zero-wait hop to next eligible model
    }
  }

  return {
    ok: false,
    errorCode: "ALL_MODELS_EXHAUSTED",
    tier1Exhausted: true,
    message:
      "No planning model available right now (quota reached or service unavailable). Please try again later.",
    attempts,
  };
}

/**
 * Diagnostic view of ready vs. cooled-down models.
 */
export function getRouterStatus(now = Date.now) {
  const nowMs = typeof now === "function" ? now() : Number(now) || Date.now();
  return PLANNER_MODELS.map((m) => {
    const cd = cooldownMap.get(m.id);
    const active = Boolean(cd && cd.cooldownUntil > nowMs);
    return {
      model: m.id,
      tier: m.tier,
      ready: !active,
      reason: active ? cd.reason : null,
      cooldownRemainingSec: active ? Math.ceil((cd.cooldownUntil - nowMs) / 1000) : 0,
    };
  });
}

/**
 * Clear all router cooldowns from memory and chrome.storage.session.
 */
export async function resetRouterCooldowns() {
  cooldownMap = new Map();
  cooldownsLoadedFromStorage = false;
  aliasCache = { fetchedAt: 0, aliases: {}, liveIds: [] };
  if (hasSessionStorage()) {
    try {
      await chrome.storage.session.remove([COOLDOWN_STORAGE_KEY, ALIAS_STORAGE_KEY]);
    } catch {
      try {
        await chrome.storage.session.set({ [COOLDOWN_STORAGE_KEY]: {}, [ALIAS_STORAGE_KEY]: aliasCache });
      } catch {}
    }
  }
}

export function _isLoadedFromStorage() {
  return cooldownsLoadedFromStorage;
}
