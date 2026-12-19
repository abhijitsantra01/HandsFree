/**
 * SkyDiveLite Serverless — Gemini Live Model Catalog & Capability Resolver
 * 1-to-1 JS port of backend/voice/model_catalog.py.
 */

export const DEFAULT_PRIMARY_MODEL = "models/gemini-4-live";
export const DEFAULT_FALLBACK_MODEL = "models/gemini-3.8-live";

export const MODEL_CATALOG = Object.freeze({
  "gemini-4-live": Object.freeze({
    modelId: "gemini-4-live",
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
    defaultThinkingLevel: "minimal",
    supportsBlocking: true,
    supportsNonBlocking: true,
    description:
      "Default fast unified Live model (BLOCKING on minimal; NON_BLOCKING on low/medium/high).",
  }),
  "gemini-3.8-live-extended-thinking": Object.freeze({
    modelId: "gemini-3.8-live-extended-thinking",
    supportedThinkingLevels: ["low", "medium", "high"],
    defaultThinkingLevel: "low",
    supportsBlocking: false,
    supportsNonBlocking: true,
    description:
      "Extended reasoning Live model (NON_BLOCKING only; levels: low, medium, high).",
  }),
  "gemini-3.8-live": Object.freeze({
    modelId: "gemini-3.8-live",
    supportedThinkingLevels: [],
    defaultThinkingLevel: null,
    supportsBlocking: true,
    supportsNonBlocking: true,
    description: "Standard 3.8 Live model (no thinkingLevel; BLOCKING default).",
  }),
  "gemini-3.1-flash-live-preview": Object.freeze({
    modelId: "gemini-3.1-flash-live-preview",
    supportedThinkingLevels: [],
    defaultThinkingLevel: null,
    supportsBlocking: true,
    supportsNonBlocking: false,
    description: "3.1 Flash Live preview (no thinkingLevel; BLOCKING only).",
  }),
  "gemini-2.5-flash-native-audio-preview-12-2025": Object.freeze({
    modelId: "gemini-2.5-flash-native-audio-preview-12-2025",
    supportedThinkingLevels: [],
    defaultThinkingLevel: null,
    supportsBlocking: true,
    supportsNonBlocking: true,
    description: "2.5 Flash native audio preview (no thinkingLevel; BLOCKING default).",
  }),
});

export const MODEL_ALIASES = Object.freeze({
  "4-live": "gemini-4-live",
  "3.8-thinking": "gemini-3.8-live-extended-thinking",
  "3.8-live": "gemini-3.8-live",
  "3.1-live": "gemini-3.1-flash-live-preview",
  "2.5-live": "gemini-2.5-flash-native-audio-preview-12-2025",
});

/**
 * Strip optional "models/" prefix and resolve known aliases.
 */
export function normalizeModelId(modelName) {
  const raw = String(modelName || "gemini-4-live").trim();
  const stripped = raw.replace(/^models\//i, "").toLowerCase();
  return MODEL_ALIASES[stripped] || stripped;
}

/**
 * Ensure full "models/<id>" wire format for BidiGenerateContentSetup.
 */
export function toWireModelName(modelName) {
  return `models/${normalizeModelId(modelName)}`;
}

/**
 * Resolve model name/alias and thinking level into capability-safe Live config.
 */
export function resolveModelConfig(
  modelName = DEFAULT_PRIMARY_MODEL,
  { thinkingLevel = null, includeThoughts = false } = {}
) {
  const rawName = String(modelName || "gemini-4-live").trim();
  const lowerName = rawName.toLowerCase();

  if (lowerName.includes("transcribe") || lowerName.includes("translate")) {
    throw new Error(
      `Model '${rawName}' is transcription/translation-only and does not support browser tool calling.`
    );
  }

  const canonicalId = normalizeModelId(rawName);
  const spec = MODEL_CATALOG[canonicalId];
  if (!spec) {
    const supported = Object.keys(MODEL_CATALOG).join(", ");
    throw new Error(
      `Unsupported Live model '${rawName}'. Supported tool-calling models: ${supported}`
    );
  }

  const rawLevel = String(thinkingLevel || "").trim().toLowerCase();
  let resolvedLevel = null;

  if (spec.supportedThinkingLevels.length === 0) {
    resolvedLevel = null;
  } else if (spec.modelId === "gemini-3.8-live-extended-thinking") {
    if (!rawLevel || rawLevel === "minimal") {
      resolvedLevel = "low";
    } else if (spec.supportedThinkingLevels.includes(rawLevel)) {
      resolvedLevel = rawLevel;
    } else {
      throw new Error(
        `Invalid thinkingLevel '${rawLevel}' for ${spec.modelId}. Supported: ${spec.supportedThinkingLevels.join(", ")}`
      );
    }
  } else {
    if (!rawLevel) {
      resolvedLevel = spec.defaultThinkingLevel;
    } else if (spec.supportedThinkingLevels.includes(rawLevel)) {
      resolvedLevel = rawLevel;
    } else {
      throw new Error(
        `Invalid thinkingLevel '${rawLevel}' for ${spec.modelId}. Supported: ${spec.supportedThinkingLevels.join(", ")}`
      );
    }
  }

  const useNonBlocking =
    !spec.supportsBlocking ||
    resolvedLevel === "low" ||
    resolvedLevel === "medium" ||
    resolvedLevel === "high";
  const toolBehavior = useNonBlocking ? "NON_BLOCKING" : "BLOCKING";
  const asyncReasoning = toolBehavior === "NON_BLOCKING";
  const allowResponseScheduling = !asyncReasoning;
  const effectiveThoughts =
    Boolean(includeThoughts) && resolvedLevel !== null && resolvedLevel !== "minimal";

  return {
    modelId: spec.modelId,
    wireModel: `models/${spec.modelId}`,
    thinkingLevel: resolvedLevel,
    includeThoughts: effectiveThoughts,
    toolBehavior,
    asyncReasoning,
    allowResponseScheduling,
  };
}

/**
 * Return deduplicated [primary, fallback] wire model chain.
 */
export function resolveModelChain(
  primaryModel = DEFAULT_PRIMARY_MODEL,
  fallbackModel = DEFAULT_FALLBACK_MODEL
) {
  const primary = toWireModelName(primaryModel || DEFAULT_PRIMARY_MODEL);
  const fallback = toWireModelName(fallbackModel || DEFAULT_FALLBACK_MODEL);
  return primary === fallback ? [primary] : [primary, fallback];
}
