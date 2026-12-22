/**
 * SkyDiveLite Serverless — Pure-JS Google Workspace (Sheets / Docs / Slides) Helpers
 * Zero dependencies, zero OAuth, zero idle overhead.
 */

const A1_CELL_RE = /^(?:(?:'[^']{1,100}'|[A-Za-z0-9_]{1,64})!)?[A-Za-z]{1,3}[1-9]\d{0,6}(?::[A-Za-z]{1,3}[1-9]\d{0,6})?$/;

/**
 * Validate safe A1 notation (e.g. "A1", "AA25", "Sheet2!B4", "'My Sheet'!A1", "A1:C5").
 */
export function validateCellRef(cellRef) {
  const trimmed = String(cellRef || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Cell reference must be a non-empty string." };
  }
  if (!A1_CELL_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid cell reference '${trimmed}'. Expected A1 notation like 'A1', 'C5', 'Sheet2!A1', or "'My Sheet'!A1".`,
    };
  }
  return { ok: true, cell: trimmed };
}

function isMarkdownSeparatorRow(line) {
  const stripped = line.trim().replace(/^\|/, "").replace(/\|$/, "").trim();
  if (!stripped) return false;
  return stripped.split("|").every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function parseCsvLine(line) {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Convert Markdown pipe tables, CSV, or raw single-cell/formula text into clean TSV
 * ready for direct Google Sheets Ctrl+V paste.
 * Preserves formulas like =SUM(A1:A10) untouched.
 */
export function convertTableToTsv(rawText, format = "auto") {
  const text = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) {
    return { tsv: "", rows: 0, cols: 0 };
  }

  const fmt = String(format || "auto").trim().toLowerCase();
  if (fmt === "single_cell") {
    return { tsv: sanitizeSingleCellValue(text), rows: 1, cols: 1 };
  }

  // Only strip trailing/leading blank lines — NEVER call line.trim() on TSV lines
  // because leading \t represents an empty Column A!
  const rawLines = text.split("\n");
  while (rawLines.length > 0 && rawLines[0].trim() === "") rawLines.shift();
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop();
  const lines = rawLines.map((l) => l.replace(/\r$/, ""));

  if (lines.length === 1 && lines[0].trim().startsWith("=")) {
    return { tsv: sanitizeSingleCellValue(lines[0]), rows: 1, cols: 1 };
  }

  if (fmt === "tsv") {
    const colCounts = lines.map((l) => l.split("\t").length);
    return { tsv: lines.join("\n"), rows: lines.length, cols: Math.max(...colCounts) };
  }

  const trimmedLines = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  const looksLikeMarkdownTable =
    fmt === "markdown" ||
    (trimmedLines.length >= 2 &&
      trimmedLines[0].includes("|") &&
      (trimmedLines.some(isMarkdownSeparatorRow) || trimmedLines[0].startsWith("|")));

  if (looksLikeMarkdownTable) {
    const rows = [];
    for (const line of trimmedLines) {
      if (isMarkdownSeparatorRow(line)) continue;
      if (!line.includes("|")) continue;
      const inner = line.replace(/^\|/, "").replace(/\|$/, "");
      const cells = inner.split("|").map((c) => c.trim());
      rows.push(cells);
    }
    if (rows.length > 0) {
      const cols = Math.max(...rows.map((r) => r.length));
      return {
        tsv: rows.map((r) => r.join("\t")).join("\n"),
        rows: rows.length,
        cols,
      };
    }
  }

  if (fmt === "csv") {
    const rows = trimmedLines.map(parseCsvLine);
    const cols = Math.max(...rows.map((r) => r.length));
    return {
      tsv: rows.map((r) => r.join("\t")).join("\n"),
      rows: rows.length,
      cols,
    };
  }

  // Already TSV or single value / multiline plain text — preserve leading/interior tabs!
  const hasTabs = lines.some((l) => l.includes("\t"));
  if (hasTabs) {
    const cols = Math.max(...lines.map((l) => l.split("\t").length));
    return { tsv: lines.join("\n"), rows: lines.length, cols };
  }

  return { tsv: lines.join("\n"), rows: lines.length, cols: 1 };
}

/**
 * Strip literal tabs/newlines from single-cell updates so values can never
 * spill horizontally into neighbouring columns or vertically into the next row.
 */
export function sanitizeSingleCellValue(val) {
  return String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/**
 * Compare a live Formula Bar readback value against the intended value.
 * Accepts numeric formatting equivalents like "75000" <-> "75,000" <-> "$75,000".
 */
export function valuesMatchReadback(expected, actual) {
  const e = String(expected ?? "").trim();
  const a = String(actual ?? "").trim();
  if (e === a) return true;
  if (e.toLowerCase() === a.toLowerCase()) return true;

  const toNum = (s) => {
    const stripped = s.replace(/[$,\s%]/g, "");
    if (!/^-?\d+(\.\d+)?$/.test(stripped)) return null;
    const n = Number(stripped);
    return Number.isFinite(n) ? n : null;
  };
  const en = toNum(e);
  const an = toNum(a);
  if (en !== null && an !== null && Math.abs(en - an) < 1e-9) {
    return true;
  }
  return false;
}

/**
 * Verify a live header cell text matches the expected header name (Gate 2).
 */
export function headersMatch(expectedHeader, liveHeader) {
  const norm = (s) =>
    String(s ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  const e = norm(expectedHeader);
  const a = norm(liveHeader);
  if (!e || !a) return false;
  return e === a || a.includes(e) || e.includes(a);
}

/**
 * Extract spreadsheetId and gid from a Google Sheets URL.
 * Prefers URL hash #gid= because Google Sheets updates the hash on tab switch.
 */
export function extractSpreadsheetInfo(url) {
  const s = String(url || "");
  const idMatch = s.match(/\/spreadsheets\/d\/([^/?#]+)/);
  if (!idMatch) return null;
  const hashGid = s.match(/#[^]*?gid=(\d+)/i);
  const queryGid = s.match(/[?&]gid=(\d+)/i);
  return {
    spreadsheetId: idMatch[1],
    gid: hashGid ? hashGid[1] : queryGid ? queryGid[1] : "0",
  };
}

/**
 * Alias kept for backward compatibility.
 */
export function parseSpreadsheetUrl(url) {
  return extractSpreadsheetInfo(url);
}

/**
 * Convert 0-based column index to A1 column letters (0 -> "A", 25 -> "Z", 26 -> "AA").
 */
export function columnIndexToLetter(index) {
  let n = Number(index);
  if (!Number.isInteger(n) || n < 0) return "A";
  let letters = "";
  while (n >= 0) {
    letters = String.fromCharCode((n % 26) + 65) + letters;
    n = Math.floor(n / 26) - 1;
  }
  return letters;
}

/**
 * Convert A1 column letters to 0-based index ("A" -> 0, "Z" -> 25, "AA" -> 26).
 */
export function columnLetterToIndex(letters) {
  const clean = String(letters || "").trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(clean)) return -1;
  let idx = 0;
  for (let i = 0; i < clean.length; i += 1) {
    idx = idx * 26 + (clean.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/**
 * Strict column resolution (NEVER defaults to column 0 / A):
 *   1. Direct column letter (^[A-Za-z]{1,3}$) if it does NOT literally match a header name
 *   2. Exact case-insensitive header text (trimmed, collapsed inner spaces)
 *   3. Normalized alphanumeric header text (e.g. "customer_id" <-> "Customer ID")
 *   4. Unique partial/substring match ONLY if EXACTLY 1 header matches
 *
 * Returns { ok: true, index, letter, header, isLetterInput } or
 *         { ok: false, error, availableHeaders }.
 */
export function resolveColumnStrict(colOrHeader, headers = []) {
  const raw = String(colOrHeader || "").trim();
  const cleanHeaders = headers.map((h) => String(h ?? "").trim().replace(/\s+/g, " "));
  if (!raw) {
    return { ok: false, error: "Column name or letter is empty.", availableHeaders: cleanHeaders };
  }

  const lower = raw.toLowerCase().replace(/\s+/g, " ");
  const exactIdx = cleanHeaders.findIndex((h) => h.toLowerCase() === lower);
  if (exactIdx >= 0) {
    return {
      ok: true,
      index: exactIdx,
      letter: columnIndexToLetter(exactIdx),
      header: cleanHeaders[exactIdx],
      isLetterInput: false,
    };
  }

  if (/^[A-Za-z]{1,3}$/.test(raw)) {
    const letterIdx = columnLetterToIndex(raw);
    if (letterIdx >= 0) {
      return {
        ok: true,
        index: letterIdx,
        letter: columnIndexToLetter(letterIdx),
        header: cleanHeaders[letterIdx] || "",
        isLetterInput: true,
      };
    }
  }

  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const normRaw = norm(raw);
  if (normRaw) {
    const normMatches = cleanHeaders
      .map((h, i) => ({ h, i }))
      .filter(({ h }) => norm(h) === normRaw);
    if (normMatches.length === 1) {
      const m = normMatches[0];
      return {
        ok: true,
        index: m.i,
        letter: columnIndexToLetter(m.i),
        header: m.h,
        isLetterInput: false,
      };
    }
  }

  const partialMatches = cleanHeaders
    .map((h, i) => ({ h, i }))
    .filter(({ h }) => h.toLowerCase().includes(lower));
  if (partialMatches.length === 1) {
    const m = partialMatches[0];
    return {
      ok: true,
      index: m.i,
      letter: columnIndexToLetter(m.i),
      header: m.h,
      isLetterInput: false,
    };
  }
  if (partialMatches.length > 1) {
    return {
      ok: false,
      error: `Ambiguous column '${raw}' matched multiple headers: ${partialMatches.map((m) => m.h).join(", ")}`,
      availableHeaders: cleanHeaders,
    };
  }

  return {
    ok: false,
    error: `Unknown column '${raw}'. Available headers: ${cleanHeaders.filter(Boolean).join(", ")}`,
    availableHeaders: cleanHeaders,
  };
}

/**
 * Backward-compatible index helper built on resolveColumnStrict (-1 on error/ambiguity).
 */
export function resolveColumnIndex(colOrHeader, headers = []) {
  const res = resolveColumnStrict(colOrHeader, headers);
  return res.ok ? res.index : -1;
}

/**
 * Parse TSV text into structured grid metadata WITHOUT stripping leading tabs
 * (so empty leading Column A is preserved faithfully!).
 * Detects the actual 1-based headerRowNumber (first non-empty row).
 */
export function parseTsvGrid(tsvText) {
  const raw = String(tsvText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const allLines = raw.split("\n");

  // Trim trailing completely blank lines only (preserve empty leading columns!).
  while (allLines.length > 0 && allLines[allLines.length - 1].replace(/\t/g, "").trim() === "") {
    allLines.pop();
  }
  if (allLines.length === 0) {
    return {
      headers: [],
      headerRowNumber: 1,
      rows: [],
      totalRows: 0,
      nextEmptyRow: 1,
      nextEmptyCell: "A1",
    };
  }

  // Find first non-empty row to serve as header row (handles blank Row 1 cleanly).
  let headerIdx = 0;
  while (
    headerIdx < allLines.length &&
    allLines[headerIdx].replace(/\t/g, "").trim() === ""
  ) {
    headerIdx += 1;
  }
  const headerRowNumber = headerIdx + 1;

  // Strip ONLY trailing \r per line before splitting on \t — NEVER call line.trim()!
  const splitRow = (line) => line.replace(/\r$/, "").split("\t").map((c) => c.trim());
  const headers = splitRow(allLines[headerIdx]);
  const rows = allLines.slice(headerIdx + 1).map(splitRow);
  const totalRows = allLines.length;
  const nextEmptyRow = totalRows + 1;

  // Detect widest populated row so blank-header columns (e.g. H1:J1) are surfaced cleanly.
  const maxWidth = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  const blankHeaderCols = [];
  for (let c = 0; c < maxWidth; c += 1) {
    const h = String(headers[c] ?? "").trim();
    if (!h) {
      blankHeaderCols.push(columnIndexToLetter(c));
    }
  }

  // Compute first non-empty column letter for nextEmptyCell (usually "A", or "B" if col A is blank).
  const firstColIdx = headers.findIndex((h) => h !== "");
  const startLetter = firstColIdx > 0 ? columnIndexToLetter(firstColIdx) : "A";

  return {
    headers,
    blankHeaderCols,
    headerRowNumber,
    rows,
    totalRows,
    nextEmptyRow,
    nextEmptyCell: `${startLetter}${nextEmptyRow}`,
  };
}

/**
 * Locate exact 1-based sheet row(s) by rowNumber or case-insensitive substring match.
 * Accounts for headerRowNumber so row numbers always match real Google Sheets rows!
 */
export function findRowMatches(grid, { match = null, rowNumber = null } = {}) {
  const rows = grid?.rows || [];
  const headerRowNumber = grid?.headerRowNumber || 1;
  const firstDataRow = headerRowNumber + 1;

  if (rowNumber !== null && rowNumber !== undefined) {
    const rn = Number(rowNumber);
    if (!Number.isInteger(rn) || rn < firstDataRow || rn > (grid?.totalRows || headerRowNumber)) {
      return {
        ok: false,
        error: `Row ${rowNumber} is out of bounds (data rows: ${firstDataRow}..${grid?.totalRows || headerRowNumber}).`,
        ambiguousMatches: [],
      };
    }
    return {
      ok: true,
      rowNumber: rn,
      rowValues: rows[rn - firstDataRow] || [],
      ambiguousMatches: [],
    };
  }

  const needle = String(match || "").trim().toLowerCase();
  if (!needle) {
    return {
      ok: false,
      error: "Provide either 'match' (name/ID) or 'row' (1-based row number).",
      ambiguousMatches: [],
    };
  }

  const hits = [];
  for (let i = 0; i < rows.length; i += 1) {
    const vals = rows[i];
    if (vals.some((c) => String(c || "").toLowerCase().includes(needle))) {
      hits.push({ rowNumber: i + firstDataRow, rowValues: vals });
    }
  }

  if (hits.length === 0) {
    return {
      ok: false,
      error: `No row matched '${match}'.`,
      ambiguousMatches: [],
    };
  }
  if (hits.length > 1) {
    return {
      ok: false,
      error: `Multiple rows (${hits.length}) matched '${match}'. Please narrow down by full name or ID.`,
      ambiguousMatches: hits.slice(0, 6),
    };
  }
  return {
    ok: true,
    rowNumber: hits[0].rowNumber,
    rowValues: hits[0].rowValues,
    ambiguousMatches: [],
  };
}

/**
 * Map { "Salary": "70000", "Department": "HR" } on rowNumber into exact verified update descriptors.
 */
export function buildRowCellUpdates(grid, rowNumber, updatesObject = {}) {
  const headers = grid?.headers || [];
  const headerRowNumber = grid?.headerRowNumber || 1;
  const updates = [];
  const errors = [];

  for (const [key, value] of Object.entries(updatesObject || {})) {
    const resolved = resolveColumnStrict(key, headers);
    if (!resolved.ok) {
      errors.push(resolved.error);
      continue;
    }
    updates.push({
      column: key,
      expectedHeader: resolved.isLetterInput ? "" : resolved.header,
      headerCell: `${resolved.letter}${headerRowNumber}`,
      cell: `${resolved.letter}${rowNumber}`,
      colIndex: resolved.index,
      letter: resolved.letter,
      value: sanitizeSingleCellValue(value),
    });
  }

  return { ok: errors.length === 0 && updates.length > 0, updates, errors };
}

/**
 * Inspect the last 3 non-empty rows and detect common ID prefix/number patterns
 * (e.g. CID124 -> next ID suggestion CID125).
 */
export function inferNextSequenceHint(grid) {
  const rows = grid?.rows || [];
  const headers = grid?.headers || [];
  const lastRows = rows.slice(-3);
  let idHint = null;

  for (let col = 0; col < Math.min(3, Math.max(headers.length, 3)); col += 1) {
    const lastVal = String(rows[rows.length - 1]?.[col] || "").trim();
    const match = lastVal.match(/^([A-Za-z_-]+)(\d+)$/);
    if (match) {
      const prefix = match[1];
      const numStr = match[2];
      const nextNum = String(Number.parseInt(numStr, 10) + 1).padStart(numStr.length, "0");
      idHint = `${prefix}${nextNum}`;
      break;
    }
  }

  return {
    headers,
    lastRowsPreview: lastRows,
    nextEmptyCell: grid?.nextEmptyCell || "A1",
    idHint,
  };
}

/**
 * Parse a Google Sheets Ctrl+F match counter string (e.g. "1 of 1", "1 of 3", "0 of 0", "2 of 2").
 */
export function parseSheetsFindCounter(text) {
  const raw = String(text || "").trim();
  const m = raw.match(/(\d+)\s+of\s+(\d+)/i);
  if (!m) {
    return { ok: false, parsed: false, current: 0, total: 0, notFound: false, ambiguous: false };
  }
  const current = Number.parseInt(m[1], 10);
  const total = Number.parseInt(m[2], 10);
  if (total === 0) {
    return { ok: false, parsed: true, current: 0, total: 0, notFound: true, ambiguous: false };
  }
  if (total > 1) {
    return { ok: false, parsed: true, current, total, notFound: false, ambiguous: true };
  }
  return { ok: true, parsed: true, current, total, notFound: false, ambiguous: false };
}

/**
 * Parse an A1 cell ref (e.g. "A14", "Sheet1!B14") into { col, row, colIndex, cell }.
 */
export function parseCellRefToRowCol(cellRef) {
  const raw = String(cellRef || "")
    .replace(/^[^!]+!/, "")
    .trim()
    .toUpperCase();
  const m = raw.match(/^([A-Z]{1,3})([1-9]\d*)$/);
  if (!m) return null;
  return {
    cell: `${m[1]}${m[2]}`,
    col: m[1],
    row: Number.parseInt(m[2], 10),
    colIndex: columnLetterToIndex(m[1]),
  };
}

/**
 * Block accidental duplicate partial-row appends when the first non-empty value
 * (e.g. "Sophia Martinez") already exists in the sheet's first populated column.
 */
export function detectDuplicateAppend(grid, tsvText) {
  const headers = grid?.headers || [];
  const rows = grid?.rows || [];
  const headerRowNumber = grid?.headerRowNumber || 1;
  const firstDataRow = headerRowNumber + 1;
  const firstColIdx = Math.max(0, headers.findIndex((h) => String(h || "").trim() !== ""));

  const incomingLines = String(tsvText ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.replace(/\t/g, "").trim() !== "");

  if (incomingLines.length === 0 || rows.length === 0) {
    return { duplicateDetected: false };
  }

  // Guard partial rows (fewer columns than the full table width, e.g. ["Sophia Martinez", "60000"]).
  const headerWidth = headers.filter((h) => String(h || "").trim() !== "").length;
  for (const line of incomingLines) {
    const cells = line.replace(/\r$/, "").split("\t").map((c) => c.trim());
    const nonEmptyCells = cells.filter(Boolean);
    const isPartial = headerWidth > 0 && cells.length < headerWidth;
    if (!isPartial && incomingLines.length > 1) continue;
    const candidate = (cells[firstColIdx] || nonEmptyCells[0] || "").trim();
    if (!candidate) continue;
    const needle = candidate.toLowerCase();
    for (let i = 0; i < rows.length; i += 1) {
      const existingVal = String(rows[i]?.[firstColIdx] ?? "").trim().toLowerCase();
      if (existingVal && existingVal === needle) {
        const existingRow = i + firstDataRow;
        return {
          duplicateDetected: true,
          existingRow,
          matchedValue: candidate,
          suggestion:
            "Use mode: 'update_row' with match and updates instead of appending a new row.",
        };
      }
    }
  }
  return { duplicateDetected: false };
}

/**
 * Validate a single A1 cell or rectangular range (e.g. "H2:J2", "F2:F11", "'Sheet 2'!A1:E20").
 */
export function validateRangeRef(range) {
  const res = validateCellRef(range);
  if (!res.ok) {
    return {
      ok: false,
      error: `Invalid range reference '${String(range || "").trim()}'. Expected A1 cell or range like 'H2:J2', 'F2:F11', or "'Sheet 2'!A1:E20".`,
    };
  }
  return { ok: true, range: res.cell };
}

/**
 * Strict vertical column serializer — makes horizontal spills structurally impossible.
 * Always emits N rows x 1 col joined strictly by "\n" with zero "\t" characters.
 */
export function buildColumnFillTsv(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return {
      ok: false,
      errorType: "shape_mismatch",
      error: "values must be a non-empty array of vertical cell values (never a raw tab-separated string).",
    };
  }
  const clean = values.map((v) => sanitizeSingleCellValue(v));
  return {
    ok: true,
    tsv: clean.join("\n"),
    values: clean,
    rows: clean.length,
    cols: 1,
  };
}

/**
 * Strict 2D row-append serializer with header deduplication and column-count enforcement.
 */
export function buildRowsAppendTsv(rows, headers = [], { skipHeaderIfMatches = true } = {}) {
  if (!Array.isArray(rows) || rows.length === 0 || !rows.every(Array.isArray)) {
    return {
      ok: false,
      errorType: "shape_mismatch",
      error: "rows must be a non-empty 2D array of row arrays.",
    };
  }

  const cleanHeaders = Array.isArray(headers)
    ? headers.map((h) => String(h ?? "").trim())
    : [];
  // Ignore trailing empty header slots when determining expected table width.
  let expectedCols = cleanHeaders.length;
  while (expectedCols > 0 && cleanHeaders[expectedCols - 1] === "") {
    expectedCols -= 1;
  }

  const norm = (s) =>
    String(s ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");

  let dataRows = rows.map((row) => row.map((cell) => sanitizeSingleCellValue(cell)));
  if (skipHeaderIfMatches && expectedCols > 0 && dataRows.length > 0) {
    const firstRow = dataRows[0];
    const headerSlice = cleanHeaders.slice(0, expectedCols).map(norm);
    const firstSlice = firstRow.slice(0, expectedCols).map(norm);
    const matchesHeader =
      firstRow.length >= expectedCols &&
      headerSlice.every((h, idx) => !h || h === firstSlice[idx]);
    if (matchesHeader) {
      dataRows = dataRows.slice(1);
    }
  }

  if (dataRows.length === 0) {
    return {
      ok: false,
      errorType: "shape_mismatch",
      error: "No data rows remain after stripping the matching header row.",
    };
  }

  if (expectedCols > 0) {
    const actualRowLengths = dataRows.map((r) => r.length);
    const mismatched = actualRowLengths.some((len) => len !== expectedCols);
    if (mismatched) {
      return {
        ok: false,
        errorType: "shape_mismatch",
        stopRetrying: true,
        expectedCols,
        actualRowLengths,
        error: `Shape mismatch: expected ${expectedCols} column(s) per row (${cleanHeaders.slice(0, expectedCols).join(", ")}), got row length(s) [${actualRowLengths.join(", ")}].`,
      };
    }
  }

  return {
    ok: true,
    tsv: dataRows.map((r) => r.join("\t")).join("\n"),
    rows: dataRows.length,
    cols: expectedCols || Math.max(...dataRows.map((r) => r.length)),
  };
}

const GRADE_TOKEN_RE = /^(?:[A-DF][+-]?|S\+?)$/i;
const NUMBER_TOKEN_RE = /^[-+]?\$?\d[\d,]*(?:\.\d+)?%?$/;

/**
 * Classify a column's non-empty values as "number", "grade", "text", "empty", or "mixed".
 */
export function inferColumnType(values = []) {
  const nonEmpty = (Array.isArray(values) ? values : [])
    .map((v) => String(v ?? "").trim())
    .filter((v) => v !== "");
  if (nonEmpty.length === 0) return "empty";

  let numCount = 0;
  let gradeCount = 0;
  let textCount = 0;
  for (const val of nonEmpty) {
    if (NUMBER_TOKEN_RE.test(val.replace(/\s+/g, ""))) {
      numCount += 1;
    } else if (GRADE_TOKEN_RE.test(val)) {
      gradeCount += 1;
    } else {
      textCount += 1;
    }
  }

  if (numCount === nonEmpty.length) return "number";
  if (gradeCount === nonEmpty.length) return "grade";
  if (textCount === nonEmpty.length) return "text";
  return "mixed";
}

/**
 * Detect unsafe overwrites before running fill_column.
 * Pauses with stopRetrying: true if incoming type conflicts strongly with existing values
 * (e.g. number overwriting grade) or multiple existing non-empty cells would be overwritten.
 */
export function detectColumnCollision(
  existingCells = [],
  newValues = [],
  { startRow = 2, columnLetter = "A", force = false } = {}
) {
  const existingSlice = [];
  const conflictRows = [];
  const sampleExisting = [];

  for (let i = 0; i < newValues.length; i += 1) {
    const prev = String(existingCells[i] ?? "").trim();
    existingSlice.push(prev);
    if (prev !== "") {
      conflictRows.push(startRow + i);
      if (sampleExisting.length < 5) {
        sampleExisting.push(`${columnLetter}${startRow + i}=${prev}`);
      }
    }
  }

  const willOverwriteCount = conflictRows.length;
  if (force === true || willOverwriteCount === 0) {
    return { ok: true, willOverwriteCount };
  }

  const existingType = inferColumnType(existingSlice);
  const incomingType = inferColumnType(newValues);
  const strongTypeConflict =
    (existingType === "grade" && incomingType === "number") ||
    (existingType === "number" && incomingType === "grade");

  if (strongTypeConflict || willOverwriteCount > 1) {
    const firstRow = conflictRows[0];
    const lastRow = conflictRows[conflictRows.length - 1];
    const conflictRange =
      firstRow === lastRow
        ? `${columnLetter}${firstRow}`
        : `${columnLetter}${firstRow}:${columnLetter}${lastRow}`;
    return {
      ok: false,
      errorType: "collision_warning",
      stopRetrying: true,
      conflictRange,
      willOverwriteCount,
      existingType,
      incomingType,
      sampleExisting,
      message: `Paused: ${conflictRange} already has ${willOverwriteCount} non-empty ${existingType} cell(s) (${sampleExisting.join(", ")}), and incoming values are ${incomingType}. Confirm with force=true to overwrite or move/clear the existing data first.`,
    };
  }

  return { ok: true, willOverwriteCount };
}

export const DEBUGGER_DETACH_STANDARD_MS = 1500;
export const DEBUGGER_DETACH_WORKSPACE_MS = 4000;

export function isWorkspaceUrl(url) {
  const raw = String(url || "").toLowerCase();
  return (
    raw.includes("docs.google.com/spreadsheets") ||
    raw.includes("docs.google.com/document") ||
    raw.includes("docs.google.com/presentation")
  );
}

export function getDebuggerDetachGraceMs(url) {
  return isWorkspaceUrl(url)
    ? DEBUGGER_DETACH_WORKSPACE_MS
    : DEBUGGER_DETACH_STANDARD_MS;
}
