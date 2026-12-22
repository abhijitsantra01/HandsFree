/**
 * SkyDiveLite Serverless — Pure-JS Code Normalizer & Raw-Code Parser
 * Zero dependencies. Safe for MV3 Service Worker and Node unit tests.
 */

const EXT_BY_LANGUAGE = {
  html: "html",
  htm: "html",
  javascript: "js",
  js: "js",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  jsx: "jsx",
  python: "py",
  py: "py",
  css: "css",
  json: "json",
  sql: "sql",
  markdown: "md",
  md: "md",
  bash: "sh",
  sh: "sh",
  yaml: "yml",
  yml: "yml",
  java: "java",
  cpp: "cpp",
  c: "c",
  go: "go",
  rust: "rs",
  rs: "rs",
};

export function defaultFilenameForLanguage(language = "html") {
  const norm = String(language || "html").trim().toLowerCase();
  const ext = EXT_BY_LANGUAGE[norm] || "txt";
  return `output.${ext}`;
}

/**
 * Normalize indentation and whitespace of generated code without altering
 * nested structure:
 * - Strip surrounding Markdown fences if present
 * - Normalize CRLF/CR -> LF
 * - Expand leading tabs to 2 spaces
 * - Dedent accidental common leading whitespace across all non-empty lines
 * - Trim trailing spaces per line
 * - Collapse 3+ consecutive blank lines down to 1
 * - Ensure a single trailing newline
 */
export function normalizeCode(rawCode, _language = "") {
  let text = String(rawCode ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // Strip a single outer Markdown fence pair if present.
  const trimmedOuter = text.trim();
  const fenceMatch = trimmedOuter.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (fenceMatch) {
    text = fenceMatch[1];
  }

  let lines = text.split("\n").map((line) => {
    const noTrail = line.replace(/[ \t]+$/g, "");
    return noTrail.replace(/^[ \t]+/, (ws) => ws.replace(/\t/g, "  "));
  });

  // Compute common leading spaces across non-empty lines.
  let minIndent = Infinity;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^ +/);
    const count = match ? match[0].length : 0;
    if (count < minIndent) minIndent = count;
  }
  if (Number.isFinite(minIndent) && minIndent > 0) {
    lines = lines.map((line) => (line.length >= minIndent ? line.slice(minIndent) : line));
  }

  // Collapse 3+ consecutive blank lines down to 1 blank line.
  const collapsed = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line.trim().length === 0) {
      blankRun += 1;
      if (blankRun <= 1) collapsed.push("");
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }

  while (collapsed.length > 0 && collapsed[0] === "") collapsed.shift();
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") collapsed.pop();

  return collapsed.length > 0 ? `${collapsed.join("\n")}\n` : "";
}

/**
 * Parse raw-code worker response format:
 *   <SUMMARY>...</SUMMARY>
 *   <FILENAME>...</FILENAME>
 *   ```<lang>
 *   <code>
 *   ```
 */
export function parseRawCodeResponse(text, fallbackLanguage = "html") {
  const raw = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();

  const summaryMatch = raw.match(/<SUMMARY>([\s\S]*?)<\/SUMMARY>/i);
  const filenameMatch = raw.match(/<FILENAME>([\s\S]*?)<\/FILENAME>/i);
  const codeBlockMatch = raw.match(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/);

  let language = String(codeBlockMatch?.[1] || fallbackLanguage || "html").trim().toLowerCase();
  if (!language) language = String(fallbackLanguage || "html").toLowerCase();

  let rawCode;
  if (codeBlockMatch) {
    rawCode = codeBlockMatch[2];
  } else {
    // Strip delimiter tags if model omitted fences.
    rawCode = raw
      .replace(/<SUMMARY>[\s\S]*?<\/SUMMARY>/gi, "")
      .replace(/<FILENAME>[\s\S]*?<\/FILENAME>/gi, "")
      .trim();
  }

  const code = normalizeCode(rawCode, language);
  const filename = String(filenameMatch?.[1] || "").trim() || defaultFilenameForLanguage(language);
  const summary =
    String(summaryMatch?.[1] || "").trim() ||
    `Generated ${filename} (${code.split("\n").length - 1} lines). Ready to view or copy.`;

  return {
    summary,
    filename,
    language,
    code,
  };
}
