/**
 * SkyDiveLite Serverless — RAM-Cached Skill Registry
 * 1-to-1 JS port of backend/skills/registry.py.
 */

export const BUILTIN_SKILL_FILES = [
  "skills/builtin/github.json",
  "skills/builtin/google_sheets.json",
  "skills/builtin/universal.json",
  "skills/builtin/youtube.json",
];

export const DEFAULT_MAX_HINT_CHARS = 480;

function defaultLoadJson(relativePath) {
  const url = chrome.runtime.getURL(relativePath);
  return fetch(url).then((res) => {
    if (!res.ok) {
      throw new Error(`Failed to load ${relativePath}: HTTP ${res.status}`);
    }
    return res.json();
  });
}

function parseUrlParts(url) {
  const raw = String(url || "").trim().toLowerCase();
  if (!raw) return ["", "", ""];
  const candidate = raw.includes("://") ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    const host = (parsed.hostname || "").toLowerCase();
    const path = (parsed.pathname || "").toLowerCase();
    return [host, path, raw];
  } catch {
    return ["", "", raw];
  }
}

function isUniversal(skill) {
  if (String(skill.domain || "").trim().toLowerCase() === "universal") {
    return true;
  }
  return (skill.match_patterns || []).some((p) => String(p).trim() === "*");
}

function hostMatches(host, patternHost) {
  if (!host || !patternHost) return false;
  return host === patternHost || host.endsWith(`.${patternHost}`);
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${pattern}$`, "i");
}

function patternMatches(host, path, fullUrl, pattern) {
  const pat = String(pattern || "").trim().toLowerCase();
  if (!pat || pat === "*") return pat === "*";
  if (!host && !fullUrl) return false;

  const hostAndPath = `${host}${path}`;
  if (pat.includes("*") || pat.includes("?") || pat.includes("[")) {
    if (pat.startsWith("*.") && !pat.includes("/")) {
      return hostMatches(host, pat.slice(2));
    }
    const re = globToRegExp(pat);
    return re.test(host) || re.test(hostAndPath) || re.test(fullUrl);
  }

  if (pat.includes("/")) {
    const slashIdx = pat.indexOf("/");
    const patHost = pat.slice(0, slashIdx);
    const patRest = pat.slice(slashIdx + 1);
    const patPath = `/${patRest}`.replace(/\/+$/, "");
    if (!hostMatches(host, patHost)) return false;
    if (!patPath || patPath === "/") return true;
    return path === patPath || path.startsWith(`${patPath}/`);
  }

  return hostMatches(host, pat);
}

function skillMatchesUrl(skill, url) {
  const [host, path, fullUrl] = parseUrlParts(url);
  return (skill.match_patterns || []).some((pat) => patternMatches(host, path, fullUrl, pat));
}

function normalizeSkillEntry(item, defaultSource = "builtin") {
  if (!item || typeof item !== "object") return null;
  if (typeof item.id !== "string" || !item.id.trim()) return null;
  if (typeof item.domain !== "string") return null;
  if (!Array.isArray(item.match_patterns)) return null;

  const steps = Array.isArray(item.steps)
    ? item.steps
        .filter((s) => s && typeof s === "object" && typeof s.tool === "string")
        .map((s) => ({
          tool: s.tool,
          args: s.args && typeof s.args === "object" ? { ...s.args } : {},
        }))
    : [];

  return {
    id: item.id,
    domain: item.domain,
    match_patterns: item.match_patterns.map(String),
    trigger: String(item.trigger || ""),
    hint: String(item.hint || ""),
    steps,
    source: item.source === "learned" ? "learned" : defaultSource,
    verified_count: Number.isInteger(item.verified_count) ? item.verified_count : 1,
  };
}

export class SkillRegistry {
  constructor({ loadJson = null, files = BUILTIN_SKILL_FILES } = {}) {
    this._loadJson = loadJson || defaultLoadJson;
    this._files = files;
    this._skills = [];
    this._byId = new Map();
    this._initialized = false;
  }

  get skills() {
    return this._skills.slice();
  }

  get isInitialized() {
    return this._initialized;
  }

  async init() {
    await this.reload();
    this._initialized = true;
    return this;
  }

  async reload() {
    const byId = new Map();
    for (const file of this._files) {
      try {
        const payload = await this._loadJson(file);
        const rawItems = Array.isArray(payload)
          ? payload
          : Array.isArray(payload?.skills)
            ? payload.skills
            : [];
        for (const item of rawItems) {
          const entry = normalizeSkillEntry(item, "builtin");
          if (entry) {
            byId.set(entry.id, entry);
          }
        }
      } catch (err) {
        console.warn(`[SkyDiveLite:Skills] Failed to load ${file}:`, err?.message || err);
      }
    }
    this._byId = byId;
    this._skills = Array.from(byId.values());
  }

  getSkill(skillId) {
    return this._byId.get(skillId) || null;
  }

  getRunnableSkills() {
    return this._skills.filter((s) => s.steps.length > 0);
  }

  getHintSkills() {
    return this._skills.filter((s) => s.steps.length === 0);
  }

  getSkillsForUrl(url, maxItems = 8) {
    if (maxItems <= 0) return [];
    const domainMatches = [];
    const universalItems = [];

    for (const skill of this._skills) {
      if (isUniversal(skill)) {
        universalItems.push(skill);
      } else if (skillMatchesUrl(skill, url)) {
        domainMatches.push(skill);
      }
    }
    return [...domainMatches, ...universalItems].slice(0, maxItems);
  }

  formatCompactHints(url, maxItems = 8, maxChars = DEFAULT_MAX_HINT_CHARS) {
    const selected = this.getSkillsForUrl(url, maxItems);
    const hints = [];
    let totalChars = 0;

    for (const skill of selected) {
      const line = `[${skill.id}] ${skill.trigger} -> ${skill.hint}`;
      if (hints.length > 0 && totalChars + line.length > maxChars) {
        break;
      }
      hints.push(line);
      totalChars += line.length;
    }
    return hints;
  }
}
