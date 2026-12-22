import assert from "node:assert/strict";
import test from "node:test";

import {
  buildMouseWheelEvent,
  searchCodeLines,
  sliceCodeWindow,
  spliceCodeLines,
} from "../core/editor_tools.js";
import {
  buildColumnFillTsv,
  buildRowCellUpdates,
  buildRowsAppendTsv,
  columnIndexToLetter,
  columnLetterToIndex,
  convertTableToTsv,
  detectColumnCollision,
  detectDuplicateAppend,
  extractSpreadsheetInfo,
  findRowMatches,
  headersMatch,
  inferColumnType,
  inferNextSequenceHint,
  parseCellRefToRowCol,
  parseSheetsFindCounter,
  parseSpreadsheetUrl,
  parseTsvGrid,
  resolveColumnIndex,
  resolveColumnStrict,
  sanitizeSingleCellValue,
  validateCellRef,
  validateRangeRef,
  valuesMatchReadback,
} from "../core/workspace_tools.js";
import { ToolRegistry, buildFunctionDeclarations } from "../voice/tool_registry.js";

test("convertTableToTsv converts Markdown tables, CSV, and preserves Sheets formulas", () => {
  const md = [
    "| Item | Qty | Total |",
    "| :--- | :---: | ---: |",
    "| Apples | 3 | =B2*2 |",
    "| Oranges | 5 | =B3*1.5 |",
  ].join("\n");
  const mdRes = convertTableToTsv(md, "auto");
  assert.equal(mdRes.rows, 3);
  assert.equal(mdRes.cols, 3);
  assert.equal(
    mdRes.tsv,
    "Item\tQty\tTotal\nApples\t3\t=B2*2\nOranges\t5\t=B3*1.5"
  );

  const csvRes = convertTableToTsv('Name,Score\n"Alice, A",95\nBob,88', "csv");
  assert.equal(csvRes.rows, 3);
  assert.equal(csvRes.cols, 2);
  assert.equal(csvRes.tsv, "Name\tScore\nAlice, A\t95\nBob\t88");

  const formulaRes = convertTableToTsv("=SUM(A1:A10)", "auto");
  assert.equal(formulaRes.rows, 1);
  assert.equal(formulaRes.cols, 1);
  assert.equal(formulaRes.tsv, "=SUM(A1:A10)");
});

test("validateCellRef accepts valid A1 references and rejects malformed/unsafe input", () => {
  assert.equal(validateCellRef("A1").ok, true);
  assert.equal(validateCellRef("AA25").ok, true);
  assert.equal(validateCellRef("Sheet2!B4").ok, true);
  assert.equal(validateCellRef("'My Sheet'!A1").ok, true);
  assert.equal(validateCellRef("A1:C10").ok, true);

  assert.equal(validateCellRef("").ok, false);
  assert.equal(validateCellRef("A1; DROP TABLE").ok, false);
  assert.equal(validateCellRef("123").ok, false);
  assert.equal(validateCellRef("A0").ok, false);
});

test("searchCodeLines and sliceCodeWindow return exact 1-based line numbers and context", () => {
  const doc = Array.from({ length: 120 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
  const search = searchCodeLines(doc, "line42 =");
  assert.equal(search.totalLines, 120);
  assert.equal(search.matches.length, 1);
  assert.equal(search.matches[0].line, 42);
  assert.equal(search.matches[0].contextStartLine, 39);
  assert.equal(search.matches[0].contextEndLine, 45);
  assert.ok(search.matches[0].context.includes("42: const line42 = 42;"));

  // Window capped to 80 lines max
  const win = sliceCodeWindow(doc, { startLine: 1, endLine: 120 });
  assert.equal(win.endLine, 80);
  assert.equal(win.lines.length, 80);
});

test("spliceCodeLines enforces expected_snippet and patches cleanly on match", () => {
  const doc = "function greet() {\n  return 'hi';\n}\n";

  const mismatch = spliceCodeLines(doc, {
    startLine: 2,
    endLine: 2,
    newCode: "  return 'hello';",
    expectedSnippet: "return 'bye'",
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error_code, "ERR_SNIPPET_MISMATCH");
  assert.ok(mismatch.actualLines.includes("2:   return 'hi';"));

  const ok = spliceCodeLines(doc, {
    startLine: 2,
    endLine: 2,
    newCode: "  return 'hello';",
    expectedSnippet: "return 'hi'",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.replacedLineCount, 1);
  assert.equal(ok.newLineCount, 1);
  assert.equal(ok.nextText, "function greet() {\n  return 'hello';\n}\n");
});

test("buildMouseWheelEvent always includes explicit numeric deltaX and deltaY", () => {
  const down = buildMouseWheelEvent({ x: 500, y: 400, direction: "down", amount: 600 });
  assert.equal(down.type, "mouseWheel");
  assert.equal(typeof down.deltaX, "number");
  assert.equal(typeof down.deltaY, "number");
  assert.equal(down.deltaX, 0);
  assert.equal(down.deltaY, 600);

  const left = buildMouseWheelEvent({ x: 500, y: 400, direction: "left", amount: 300 });
  assert.equal(left.deltaX, -300);
  assert.equal(left.deltaY, 0);
});

test("all 4 precision tools are declared in tool_registry with valid voiceMode", async () => {
  const decls = buildFunctionDeclarations("BLOCKING");
  const byName = new Map(decls.map((d) => [d.name, d]));
  for (const name of ["read_code_lines", "edit_code_lines", "sheets_write_data", "workspace_find_replace"]) {
    assert.ok(byName.has(name), `Missing declaration: ${name}`);
    assert.equal(byName.get(name).parameters.type, "OBJECT");
  }

  const registry = new ToolRegistry({
    onReadCodeLines: async () => ({ success: true, status: "ok", totalLines: 10 }),
    onEditCodeLines: async () => ({ success: true, status: "ok", replacedLineCount: 1 }),
    onSheetsWriteData: async () => ({ success: true, status: "ok", cell: "A1" }),
    onWorkspaceFindReplace: async () => ({ success: true, status: "ok" }),
  });

  assert.equal((await registry.dispatch("read_code_lines", { query: "foo" })).voiceMode, "speak");
  assert.equal(
    (await registry.dispatch("edit_code_lines", { start_line: 1, end_line: 1, new_code: "x" })).voiceMode,
    "silent"
  );
  assert.equal(
    (await registry.dispatch("sheets_write_data", { cell: "A1", data: "123" })).voiceMode,
    "silent"
  );
  assert.equal(
    (await registry.dispatch("workspace_find_replace", { find_text: "a", replace_text: "b" })).voiceMode,
    "silent"
  );
});

test("parseTsvGrid, findRowMatches, buildRowCellUpdates, and inferNextSequenceHint work accurately", () => {
  const parsedUrl = parseSpreadsheetUrl("https://docs.google.com/spreadsheets/d/1abc_XYZ/edit#gid=42");
  assert.deepEqual(parsedUrl, { spreadsheetId: "1abc_XYZ", gid: "42" });

  const lines = ["Name\tSalary\tCustomerID"];
  for (let i = 1; i <= 30; i += 1) {
    lines.push(i === 5 ? "Michael Wilson\t65000\tCID105" : `User ${i}\t50000\tCID${100 + i}`);
  }
  lines.push(""); // trailing blank row must be ignored
  const grid = parseTsvGrid(lines.join("\n"));

  assert.deepEqual(grid.headers, ["Name", "Salary", "CustomerID"]);
  assert.equal(grid.totalRows, 31);
  assert.equal(grid.nextEmptyCell, "A32");

  // Exact match by name
  const mw = findRowMatches(grid, { match: "Michael Wilson" });
  assert.equal(mw.ok, true);
  assert.equal(mw.rowNumber, 6);

  // Exact match by row number
  const byRow = findRowMatches(grid, { rowNumber: 6 });
  assert.equal(byRow.ok, true);
  assert.equal(byRow.rowValues[0], "Michael Wilson");

  // Ambiguous match must be flagged cleanly
  const ambig = findRowMatches(grid, { match: "User 1" });
  assert.equal(ambig.ok, false);
  assert.ok(ambig.ambiguousMatches.length > 1);

  // Column header mapping
  const upd = buildRowCellUpdates(grid, 6, { Salary: "70000" });
  assert.equal(upd.ok, true);
  assert.deepEqual(upd.updates, [
    {
      column: "Salary",
      expectedHeader: "Salary",
      headerCell: "B1",
      cell: "B6",
      colIndex: 1,
      letter: "B",
      value: "70000",
    },
  ]);

  // ID sequence hint inference (CID130 -> CID131)
  const hint = inferNextSequenceHint(grid);
  assert.equal(hint.nextEmptyCell, "A32");
  assert.equal(hint.idHint, "CID131");
});

test("parseTsvGrid preserves empty leading Column A and detects blank Row 1 headerRowNumber", () => {
  // Empty leading Column A must NOT shift Name/Salary left!
  const tsvEmptyA = "\tName\tSalary\n\tRobin\t65000";
  const gridA = parseTsvGrid(tsvEmptyA);
  assert.equal(gridA.headerRowNumber, 1);
  assert.deepEqual(gridA.headers, ["", "Name", "Salary"]);
  assert.equal(gridA.nextEmptyCell, "B3");

  const robin = findRowMatches(gridA, { match: "Robin" });
  assert.equal(robin.ok, true);
  assert.equal(robin.rowNumber, 2);

  const upd = buildRowCellUpdates(gridA, robin.rowNumber, { Salary: "75000" });
  assert.equal(upd.ok, true);
  assert.equal(upd.updates[0].cell, "C2");
  assert.equal(upd.updates[0].headerCell, "C1");
  assert.equal(upd.updates[0].expectedHeader, "Salary");

  // Blank Row 1 -> headerRowNumber must be 2 and Robin must be row 3
  const tsvBlankRow1 = "\nName\tSalary\nRobin\t65000";
  const gridB = parseTsvGrid(tsvBlankRow1);
  assert.equal(gridB.headerRowNumber, 2);
  assert.deepEqual(gridB.headers, ["Name", "Salary"]);
  const robinB = findRowMatches(gridB, { match: "Robin" });
  assert.equal(robinB.ok, true);
  assert.equal(robinB.rowNumber, 3);
  const updB = buildRowCellUpdates(gridB, robinB.rowNumber, { Salary: "75000" });
  assert.equal(updB.ok, true);
  assert.equal(updB.updates[0].cell, "B3");
  assert.equal(updB.updates[0].headerCell, "B2");
});

test("columnIndexToLetter, columnLetterToIndex, and resolveColumnStrict are exact and never default to A", () => {
  const pairs = [
    ["A", 0],
    ["B", 1],
    ["Z", 25],
    ["AA", 26],
    ["AB", 27],
  ];
  for (const [letter, idx] of pairs) {
    assert.equal(columnIndexToLetter(idx), letter);
    assert.equal(columnLetterToIndex(letter), idx);
  }

  const headers = ["First Name", "Last Name", "Customer ID", "Salary"];
  const sal = resolveColumnStrict("Salary", headers);
  assert.equal(sal.ok, true);
  assert.equal(sal.index, 3);
  assert.equal(sal.letter, "D");

  const cid = resolveColumnStrict("customer id", headers);
  assert.equal(cid.ok, true);
  assert.equal(cid.index, 2);
  assert.equal(cid.letter, "C");

  // Unknown header must fail explicitly (never silently fall back to 0 / A)
  const unknown = resolveColumnStrict("Bonus", headers);
  assert.equal(unknown.ok, false);
  assert.ok(Array.isArray(unknown.availableHeaders));
  assert.equal(resolveColumnIndex("Bonus", headers), -1);

  // Ambiguous partial match must fail explicitly
  const ambig = resolveColumnStrict("Name", headers);
  assert.equal(ambig.ok, false);
  assert.match(ambig.error, /Ambiguous/i);
  assert.equal(resolveColumnIndex("Name", headers), -1);
});

test("extractSpreadsheetInfo, sanitizeSingleCellValue, headersMatch, and valuesMatchReadback behave strictly", () => {
  // Prefer hash #gid= over query ?gid=
  const info = extractSpreadsheetInfo(
    "https://docs.google.com/spreadsheets/d/1sheetABC/edit?gid=123#gid=945612"
  );
  assert.deepEqual(info, { spreadsheetId: "1sheetABC", gid: "945612" });

  // Single-cell sanitizer prevents horizontal/vertical spill
  assert.equal(sanitizeSingleCellValue("75000\tEXTRA\nROW"), "75000 EXTRA ROW");

  // Live TSV preserve leading tab in convertTableToTsv
  const rawTsv = convertTableToTsv("\tName\tSalary\n\tRobin\t65000", "tsv");
  assert.equal(rawTsv.tsv, "\tName\tSalary\n\tRobin\t65000");
  assert.equal(rawTsv.cols, 3);

  // Header verification gate refuses mismatch
  assert.equal(headersMatch("Salary", "Salary"), true);
  assert.equal(headersMatch("Salary", "Customer ID"), false);

  // Readback verification accepts formatted numbers, rejects wrong numbers
  assert.equal(valuesMatchReadback("75000", "75,000"), true);
  assert.equal(valuesMatchReadback("75000", "$75,000"), true);
  assert.equal(valuesMatchReadback("75000", "65000"), false);
});

test("parseSheetsFindCounter parses Ctrl+F match counters and cell refs accurately", () => {
  const one = parseSheetsFindCounter("1 of 1");
  assert.equal(one.ok, true);
  assert.equal(one.current, 1);
  assert.equal(one.total, 1);
  assert.equal(one.ambiguous, false);
  assert.equal(one.notFound, false);

  const three = parseSheetsFindCounter("1 of 3");
  assert.equal(three.ok, false);
  assert.equal(three.ambiguous, true);
  assert.equal(three.total, 3);

  const zero = parseSheetsFindCounter("0 of 0");
  assert.equal(zero.ok, false);
  assert.equal(zero.notFound, true);
  assert.equal(zero.total, 0);

  const two = parseSheetsFindCounter("2 of 2");
  assert.equal(two.ok, false);
  assert.equal(two.ambiguous, true);
  assert.equal(two.current, 2);
  assert.equal(two.total, 2);

  assert.deepEqual(parseCellRefToRowCol("A14"), { cell: "A14", col: "A", row: 14, colIndex: 0 });
  assert.deepEqual(parseCellRefToRowCol("Sheet1!B14"), { cell: "B14", col: "B", row: 14, colIndex: 1 });
});

test("detectDuplicateAppend blocks partial-row duplicate appends for existing people", () => {
  const lines = ["Customer Name\tSalary\tCustomer ID\tDepartment\tEmail"];
  for (let i = 1; i <= 30; i += 1) {
    lines.push(
      i === 13
        ? "Sophia Martinez\t55000\tCID113\tHR\tsophia@example.com"
        : `Person ${i}\t50000\tCID${100 + i}\tOps\tp${i}@example.com`
    );
  }
  const grid = parseTsvGrid(lines.join("\n"));

  const dup = detectDuplicateAppend(grid, "Sophia Martinez\t60000");
  assert.equal(dup.duplicateDetected, true);
  assert.equal(dup.existingRow, 14);
  assert.equal(dup.matchedValue, "Sophia Martinez");
  assert.match(dup.suggestion, /update_row/i);

  const fresh = detectDuplicateAppend(grid, "New Person\t70000");
  assert.equal(fresh.duplicateDetected, false);
});

test("workspace_find_replace schema supports match_entire_cell, match_case, and range with 35 total tools", () => {
  const decls = buildFunctionDeclarations("BLOCKING");
  assert.equal(decls.length, 35);
  const fr = decls.find((d) => d.name === "workspace_find_replace");
  assert.ok(fr);
  assert.equal(fr.parameters.properties.match_entire_cell.type, "BOOLEAN");
  assert.equal(fr.parameters.properties.match_case.type, "BOOLEAN");
  assert.equal(fr.parameters.properties.range.type, "STRING");
});

test("buildColumnFillTsv serializes strictly N x 1 vertically and sanitizes tabs", () => {
  const res = buildColumnFillTsv([85, 78, 92, 63, 75]);
  assert.equal(res.ok, true);
  assert.equal(res.tsv, "85\n78\n92\n63\n75");
  assert.equal(res.rows, 5);
  assert.equal(res.cols, 1);
  assert.equal(res.tsv.includes("\t"), false);

  const tabSanitized = buildColumnFillTsv(["85\t99", "78\n10"]);
  assert.equal(tabSanitized.ok, true);
  assert.equal(tabSanitized.tsv, "85 99\n78 10");
  assert.equal(tabSanitized.tsv.includes("\t"), false);

  assert.equal(buildColumnFillTsv("85\t78\t92").ok, false);
});

test("buildRowsAppendTsv strips matching header row and rejects shape mismatches", () => {
  const headers = ["Name", "Math", "Physics", "Chemistry"];
  const withHdr = buildRowsAppendTsv(
    [
      ["Name", "Math", "Physics", "Chemistry"],
      ["Alice", 90, 88, 92],
      ["Bob", 75, 80, 78],
    ],
    headers
  );
  assert.equal(withHdr.ok, true);
  assert.equal(withHdr.rows, 2);
  assert.equal(withHdr.cols, 4);
  assert.equal(withHdr.tsv, "Alice\t90\t88\t92\nBob\t75\t80\t78");

  const mismatch = buildRowsAppendTsv([["Alice", 90]], headers);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errorType, "shape_mismatch");
  assert.equal(mismatch.stopRetrying, true);
  assert.equal(mismatch.expectedCols, 4);
  assert.deepEqual(mismatch.actualRowLengths, [2]);
});

test("inferColumnType and detectColumnCollision catch numeric vs grade overwrites unless forced", () => {
  assert.equal(inferColumnType([85, 78, 92]), "number");
  assert.equal(inferColumnType(["A", "C", "B"]), "grade");
  assert.equal(inferColumnType(["", ""]), "empty");

  const existing = ["", "A", "B", "C", "A+"];
  const incoming = [85, 78, 92, 63, 75];
  const blocked = detectColumnCollision(existing, incoming, { startRow: 2, columnLetter: "F" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorType, "collision_warning");
  assert.equal(blocked.stopRetrying, true);
  assert.equal(blocked.existingType, "grade");
  assert.equal(blocked.incomingType, "number");
  assert.equal(blocked.conflictRange, "F3:F6");

  const forced = detectColumnCollision(existing, incoming, {
    startRow: 2,
    columnLetter: "F",
    force: true,
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.willOverwriteCount, 4);
});

test("validateRangeRef accepts valid ranges and parseTsvGrid exposes blankHeaderCols", () => {
  assert.equal(validateRangeRef("H2:J2").ok, true);
  assert.equal(validateRangeRef("F2:F11").ok, true);
  assert.equal(validateRangeRef("'Sheet 2'!A1:E20").ok, true);
  assert.equal(validateRangeRef("H2:J2; DROP").ok, false);
  assert.equal(validateRangeRef("").ok, false);

  const grid = parseTsvGrid(
    "Name\tMath\tPhysics\tChemistry\tTotal\tGrade\tStatus\t\t\t\nAlice\t90\t88\t92\t270\tA\tPass\t78\t82\t91"
  );
  assert.deepEqual(grid.blankHeaderCols, ["H", "I", "J"]);
});
