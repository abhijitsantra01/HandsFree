/**
 * SkyDiveLite Serverless — Pure-JS Surgical Code Line Helpers & CDP Wheel Builder
 * Zero dependencies. Safe for MV3 Service Worker and Node unit tests.
 */

export const MAX_CODE_WINDOW_LINES = 80;
export const MAX_SEARCH_MATCHES = 8;
export const SEARCH_CONTEXT_RADIUS = 3;

/**
 * Normalize line endings to \n and split into array of lines.
 */
export function splitLines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

/**
 * Format 1-based numbered lines for compact LLM inspection.
 */
export function formatNumberedLines(lines, startLine = 1) {
  return lines.map((line, i) => `${startLine + i}: ${line}`).join("\n");
}

/**
 * Slice a capped 1-based line window [startLine..endLine] from full document text.
 */
export function sliceCodeWindow(fullText, { startLine = 1, endLine = null, maxLines = MAX_CODE_WINDOW_LINES } = {}) {
  const all = splitLines(fullText);
  const totalLines = all.length;
  const s = Math.max(1, Math.min(Number(startLine) || 1, totalLines));
  const rawEnd = endLine !== null && endLine !== undefined ? Number(endLine) : s + maxLines - 1;
  const e = Math.max(s, Math.min(rawEnd, s + maxLines - 1, totalLines));
  const sliced = all.slice(s - 1, e);
  return {
    startLine: s,
    endLine: e,
    totalLines,
    lines: sliced,
    formatted: formatNumberedLines(sliced, s),
  };
}

/**
 * Search keyword/symbol across the entire editor document (case-insensitive)
 * and return up to MAX_SEARCH_MATCHES locations with 1-based line numbers
 * and +-SEARCH_CONTEXT_RADIUS lines of context.
 */
export function searchCodeLines(
  fullText,
  query,
  { maxMatches = MAX_SEARCH_MATCHES, contextRadius = SEARCH_CONTEXT_RADIUS } = {}
) {
  const all = splitLines(fullText);
  const totalLines = all.length;
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) {
    return { totalLines, matches: [] };
  }

  const matches = [];
  for (let i = 0; i < all.length; i += 1) {
    if (all[i].toLowerCase().includes(needle)) {
      const lineNum = i + 1;
      const ctxStart = Math.max(1, lineNum - contextRadius);
      const ctxEnd = Math.min(totalLines, lineNum + contextRadius);
      matches.push({
        line: lineNum,
        matchText: all[i],
        contextStartLine: ctxStart,
        contextEndLine: ctxEnd,
        context: formatNumberedLines(all.slice(ctxStart - 1, ctxEnd), ctxStart),
      });
      if (matches.length >= maxMatches) break;
    }
  }
  return { totalLines, matches };
}

/**
 * Validate expected_snippet and compute an atomic 1-based line-range splice.
 * If endLine < startLine, inserts newCode before startLine.
 * Preserves the caller's intentional indentation without dedenting.
 */
export function spliceCodeLines(
  fullText,
  { startLine, endLine, newCode, expectedSnippet = null } = {}
) {
  const all = splitLines(fullText);
  const totalLines = all.length;
  const s = Number(startLine);
  const e = Number(endLine);

  if (!Number.isInteger(s) || s < 1 || s > totalLines + 1) {
    return {
      ok: false,
      error_code: "ERR_INVALID_RANGE",
      error_message: `startLine ${startLine} is out of bounds (1..${totalLines + 1}).`,
    };
  }
  if (!Number.isInteger(e) || e > totalLines) {
    return {
      ok: false,
      error_code: "ERR_INVALID_RANGE",
      error_message: `endLine ${endLine} is out of bounds (0..${totalLines}).`,
    };
  }

  const isInsert = e < s;
  const actualSlice = isInsert ? [] : all.slice(s - 1, e);
  const actualText = actualSlice.join("\n");

  if (expectedSnippet && String(expectedSnippet).trim().length > 0) {
    const want = String(expectedSnippet).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!actualText.includes(want)) {
      return {
        ok: false,
        error_code: "ERR_SNIPPET_MISMATCH",
        error_message: `Lines ${s}-${e} did not contain expected_snippet.`,
        actualLines: formatNumberedLines(actualSlice, s),
        startLine: s,
        endLine: e,
      };
    }
  }

  const normalizedReplacement = String(newCode ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n$/, "");
  const replacementLines =
    normalizedReplacement.length === 0 ? [] : normalizedReplacement.split("\n");

  const nextLines = [...all];
  const deleteCount = isInsert ? 0 : e - s + 1;
  nextLines.splice(s - 1, deleteCount, ...replacementLines);

  return {
    ok: true,
    nextText: nextLines.join("\n"),
    startLine: s,
    endLine: e,
    replacedLineCount: deleteCount,
    newLineCount: replacementLines.length,
    insertText: normalizedReplacement,
  };
}

/**
 * Build a Chromium-safe CDP Input.dispatchMouseEvent(type="mouseWheel") payload.
 * ALWAYS sets BOTH numeric deltaX and deltaY explicitly to prevent -32602 errors.
 */
export function buildMouseWheelEvent({ x = 640, y = 360, direction = "down", amount = 600 } = {}) {
  const dist = Math.max(10, Math.abs(Number(amount) || 600));
  const dir = String(direction || "down").toLowerCase();
  let deltaX = 0;
  let deltaY = 0;

  if (dir === "up") deltaY = -dist;
  else if (dir === "down") deltaY = dist;
  else if (dir === "left") deltaX = -dist;
  else if (dir === "right") deltaX = dist;
  else if (dir === "top") deltaY = -Math.max(dist, 4000);
  else if (dir === "bottom") deltaY = Math.max(dist, 4000);
  else deltaY = dist;

  return {
    type: "mouseWheel",
    x: Math.round(Number(x) || 640),
    y: Math.round(Number(y) || 360),
    deltaX,
    deltaY,
  };
}
