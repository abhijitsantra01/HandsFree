import assert from "node:assert/strict";
import test from "node:test";

import {
  ALIAS_STORAGE_KEY,
  COOLDOWN_STORAGE_KEY,
  PLANNER_MODELS,
  RPM_COOLDOWN_MS,
  callPlannerModel,
  classifyModelError,
  getRouterStatus,
  resetRouterCooldowns,
} from "../core/model_router.js";

function makeResponse(status, bodyObj) {
  const text = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
  };
}

function makeOkPayload(replyText) {
  return {
    candidates: [
      {
        content: {
          parts: [{ text: replyText }],
        },
      },
    ],
  };
}

function createMockSessionStorage() {
  const store = new Map();
  return {
    store,
    api: {
      storage: {
        session: {
          async get(key) {
            return { [key]: store.get(key) };
          },
          async set(obj) {
            for (const [k, v] of Object.entries(obj)) {
              store.set(k, structuredClone(v));
            }
          },
          async remove(key) {
            store.delete(key);
          },
        },
      },
    },
  };
}

test("PLANNER_MODELS order is exact and excludes gemini-4-neon", () => {
  const ids = PLANNER_MODELS.map((m) => m.id);
  assert.deepEqual(ids, [
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ]);
  assert.equal(ids.includes("gemini-4-neon"), false);
  assert.deepEqual(
    PLANNER_MODELS.map((m) => m.tier),
    [1, 1, 1, 1, 2, 2]
  );
});

test("Zero-wait failover: Helium 429 RPM -> Hydrogen immediately, skipping Helium for 65s", async () => {
  await resetRouterCooldowns();
  let fakeNow = 1_700_000_000_000;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("gemini-helium")) {
      return makeResponse(429, { error: { message: "Rate limit exceeded per minute" } });
    }
    return makeResponse(200, makeOkPayload("from-hydrogen"));
  };

  const t0 = Date.now();
  const r1 = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan step",
    fetchImpl,
    now: () => fakeNow,
  });
  const elapsedMs = Date.now() - t0;

  assert.equal(r1.ok, true);
  assert.equal(r1.model, "gemini-4-hydrogen");
  assert.equal(r1.tier, 1);
  assert.equal(r1.text, "from-hydrogen");
  assert.ok(elapsedMs < 50, `Expected zero-wait hop (<50ms), took ${elapsedMs}ms`);
  assert.equal(calls.length, 2);

  // Subsequent call within 65s skips Helium without a network request
  calls.length = 0;
  fakeNow += 10_000;
  const r2 = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan step 2",
    fetchImpl,
    now: () => fakeNow,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.model, "gemini-4-hydrogen");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("gemini-4-hydrogen"));

  // After 65s RPM cooldown expires, Helium is eligible again
  calls.length = 0;
  fakeNow += RPM_COOLDOWN_MS + 1;
  const fetchHealed = async (url) => {
    calls.push(url);
    return makeResponse(200, makeOkPayload("from-helium"));
  };
  const r3 = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan step 3",
    fetchImpl: fetchHealed,
    now: () => fakeNow,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.model, "gemini-helium");
  assert.equal(calls.length, 1);
});

test("Daily quota 429 cools down past 65s until next PT midnight", async () => {
  await resetRouterCooldowns();
  const baseNow = Date.UTC(2026, 11, 27, 12, 0, 0);
  const fetchImpl = async (url) => {
    if (url.includes("gemini-helium")) {
      return makeResponse(429, { error: { message: "Quota exceeded: RequestsPerDay per day" } });
    }
    return makeResponse(200, makeOkPayload("ok"));
  };

  assert.equal(classifyModelError(429, "Quota exceeded per day").kind, "daily_quota");
  await callPlannerModel({
    apiKey: "test-key",
    contents: "hi",
    fetchImpl,
    now: () => baseNow,
  });

  // Still cooled down 2 minutes later (well past 65s RPM cooldown)
  const status = getRouterStatus(() => baseNow + 120_000);
  const helium = status.find((s) => s.model === "gemini-helium");
  assert.equal(helium.ready, false);
  assert.equal(helium.reason, "daily_quota");
  assert.ok(helium.cooldownRemainingSec > 65);
});

test("Tier 1 -> Tier 2 fallback respects allowTier2 flag and handles all-exhausted", async () => {
  await resetRouterCooldowns();
  const baseNow = 1_700_000_100_000;
  const tier1FailFetch = async (url) => {
    if (url.includes("gemini-helium")) return makeResponse(429, "rate limit");
    if (url.includes("gemini-4-hydrogen")) return makeResponse(503, "overloaded");
    if (url.includes("gemini-3.8-flash")) return makeResponse(404, "NOT_FOUND");
    if (url.includes("gemini-3.6-flash")) return makeResponse(429, "rate limit");
    return makeResponse(200, makeOkPayload("tier2-ok"));
  };

  const withTier2 = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan",
    allowTier2: true,
    fetchImpl: tier1FailFetch,
    now: () => baseNow,
  });
  assert.equal(withTier2.ok, true);
  assert.equal(withTier2.model, "gemini-3.5-flash-lite");
  assert.equal(withTier2.tier, 2);

  // With allowTier2: false while Tier 1 is cooled down -> ALL_MODELS_EXHAUSTED
  const withoutTier2 = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan",
    allowTier2: false,
    fetchImpl: tier1FailFetch,
    now: () => baseNow + 1000,
  });
  assert.equal(withoutTier2.ok, false);
  assert.equal(withoutTier2.errorCode, "ALL_MODELS_EXHAUSTED");
  assert.equal(withoutTier2.tier1Exhausted, true);

  // All 6 models fail -> ALL_MODELS_EXHAUSTED with full attempts trace
  await resetRouterCooldowns();
  const allFailFetch = async () => makeResponse(503, "unavailable");
  const allFail = await callPlannerModel({
    apiKey: "test-key",
    contents: "plan",
    allowTier2: true,
    fetchImpl: allFailFetch,
    now: () => baseNow,
  });
  assert.equal(allFail.ok, false);
  assert.equal(allFail.errorCode, "ALL_MODELS_EXHAUSTED");
  assert.equal(allFail.attempts.length, 6);
});

test("Auth error (401/403) fails fast in 1 attempt without poisoning cooldowns", async () => {
  await resetRouterCooldowns();
  let count = 0;
  const fetch401 = async () => {
    count += 1;
    return makeResponse(401, { error: { message: "API_KEY_INVALID" } });
  };
  const r401 = await callPlannerModel({ apiKey: "bad", contents: "x", fetchImpl: fetch401 });
  assert.equal(r401.ok, false);
  assert.equal(r401.errorCode, "AUTH_ERROR");
  assert.equal(count, 1);
  assert.equal(r401.attempts.length, 1);
  assert.equal(getRouterStatus().every((s) => s.ready), true);
});

test("Request hygiene: x-goog-api-key header, no deprecated sampling params, Hydrogen minimal -> LOW", async () => {
  await resetRouterCooldowns();
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url, init, body: JSON.parse(init.body) });
    if (url.includes("gemini-helium")) {
      return makeResponse(503, "busy");
    }
    return makeResponse(200, makeOkPayload("ok"));
  };

  await callPlannerModel({
    apiKey: "SECRET-XYZ",
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
    thinkingLevel: "minimal",
    fetchImpl,
  });

  assert.equal(captured.length, 2);
  for (const req of captured) {
    assert.ok(!req.url.includes("SECRET-XYZ"), "API key must NEVER appear in URL");
    assert.equal(req.init.headers["x-goog-api-key"], "SECRET-XYZ");
    const gc = req.body.generationConfig || {};
    assert.equal("temperature" in gc, false);
    assert.equal("top_p" in gc, false);
    assert.equal("top_k" in gc, false);
  }
  const hydrogenReq = captured.find((r) => r.url.includes("gemini-4-hydrogen"));
  assert.equal(hydrogenReq.body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
});

test("400 thinkingConfig error retries once on same model without thinkingConfig", async () => {
  await resetRouterCooldowns();
  const seenBodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    if (seenBodies.length === 1) {
      return makeResponse(400, { error: { message: "Unknown field thinkingConfig" } });
    }
    return makeResponse(200, makeOkPayload("recovered"));
  };
  const r = await callPlannerModel({
    apiKey: "test-key",
    contents: "test",
    thinkingLevel: "low",
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.model, "gemini-helium");
  assert.equal(seenBodies.length, 2);
  assert.ok(seenBodies[0].generationConfig?.thinkingConfig);
  assert.equal(seenBodies[1].generationConfig?.thinkingConfig, undefined);
});

test("chrome.storage.session persistence round-trip preserves cooldowns across restarts", async () => {
  const prevChrome = globalThis.chrome;
  const mock = createMockSessionStorage();
  globalThis.chrome = mock.api;
  try {
    await resetRouterCooldowns();
    const baseNow = 1_700_000_200_000;
    const fetchImpl = async (url) => {
      if (url.includes("gemini-helium")) return makeResponse(429, "rate limit");
      return makeResponse(200, makeOkPayload("from-hydrogen"));
    };
    await callPlannerModel({
      apiKey: "test-key",
      contents: "save cooldown",
      fetchImpl,
      now: () => baseNow,
    });
    const persisted = mock.store.get(COOLDOWN_STORAGE_KEY);
    assert.ok(persisted && persisted["gemini-helium"], "Cooldown must be persisted to chrome.storage.session");
    assert.equal(persisted["gemini-helium"].cooldownUntil, baseNow + RPM_COOLDOWN_MS);

    // Re-import fresh module instance simulation by calling with a new session read
    const calls = [];
    const r2 = await callPlannerModel({
      apiKey: "test-key",
      contents: "after restart",
      fetchImpl: async (url) => {
        calls.push(url);
        return makeResponse(200, makeOkPayload("ok"));
      },
      now: () => baseNow + 5000,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.model, "gemini-4-hydrogen");
    assert.equal(calls.length, 1);
  } finally {
    await resetRouterCooldowns();
    globalThis.chrome = prevChrome;
  }
});

test("startTier routing and explicit low-latency thinkingLevel / maxOutputTokens caps", async () => {
  await resetRouterCooldowns();
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url, body: JSON.parse(init.body) });
    return makeResponse(200, makeOkPayload("ok"));
  };

  // startTier: 2 goes straight to gemini-3.5-flash-lite with MINIMAL thinking and maxOutputTokens cap
  const rTier2 = await callPlannerModel({
    apiKey: "test-key",
    contents: "fast step",
    startTier: 2,
    maxOutputTokens: 260,
    fetchImpl,
  });
  assert.equal(rTier2.ok, true);
  assert.equal(rTier2.model, "gemini-3.5-flash-lite");
  assert.equal(rTier2.tier, 2);
  assert.equal(captured[0].body.generationConfig.maxOutputTokens, 260);
  assert.equal(captured[0].body.generationConfig.thinkingConfig.thinkingLevel, "MINIMAL");

  // startTier: 1 goes to gemini-helium with LOW thinking and explicit default maxOutputTokens cap
  const rTier1 = await callPlannerModel({
    apiKey: "test-key",
    contents: "initial plan",
    startTier: 1,
    fetchImpl,
  });
  assert.equal(rTier1.ok, true);
  assert.equal(rTier1.model, "gemini-helium");
  assert.equal(rTier1.tier, 1);
  assert.equal(captured[1].body.generationConfig.maxOutputTokens, 350);
  assert.equal(captured[1].body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
});

test("404 live model-ID auto-heal resolves alias, caches in session storage, logs warning, and stays on Tier 1", async () => {
  const prevChrome = globalThis.chrome;
  const mock = createMockSessionStorage();
  globalThis.chrome = mock.api;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    await resetRouterCooldowns();
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method || "GET" });
      if (url.endsWith("/v1beta/models")) {
        return makeResponse(200, {
          models: [
            { name: "models/gemini-helium-preview", supportedGenerationMethods: ["generateContent"] },
            { name: "models/gemini-4-hydrogen-preview", supportedGenerationMethods: ["generateContent"] },
          ],
        });
      }
      if (url.includes("/models/gemini-helium:generateContent")) {
        return makeResponse(404, { error: { message: "NOT_FOUND: model not found" } });
      }
      if (url.includes("/models/gemini-helium-preview:generateContent")) {
        return makeResponse(200, makeOkPayload("healed-helium"));
      }
      return makeResponse(500, "unexpected");
    };

    const res = await callPlannerModel({
      apiKey: "test-key",
      contents: "plan",
      startTier: 1,
      allowTier2: true,
      fetchImpl,
      now: () => 1_700_000_500_000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.model, "gemini-helium-preview");
    assert.equal(res.tier, 1);
    assert.equal(res.text, "healed-helium");
    assert.ok(warnings.some((w) => String(w[0]).includes("[HandsFree ModelRouter]") && w[1]?.status === 404));
    const aliasStore = mock.store.get(ALIAS_STORAGE_KEY);
    assert.equal(aliasStore?.aliases?.["gemini-helium"], "gemini-helium-preview");
  } finally {
    console.warn = origWarn;
    await resetRouterCooldowns();
    globalThis.chrome = prevChrome;
  }
});
