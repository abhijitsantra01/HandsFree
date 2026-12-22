import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_CONFIG } from "../core/config.js";
import {
  buildGenerateContentUrl,
  buildRawCodeRequestBody,
  buildWorkerRequestBody,
  runComplexTask,
  runRawCodeTask,
} from "../core/complex_worker.js";
import { normalizeCode, parseRawCodeResponse } from "../core/code_formatter.js";
import { ToolRegistry } from "../voice/tool_registry.js";

test("DEFAULT_CONFIG includes Flash-Lite worker defaults", () => {
  assert.equal(DEFAULT_CONFIG.workerPrimaryModel, "gemini-3.5-flash-lite");
  assert.equal(DEFAULT_CONFIG.workerFallbackModel, "gemini-3.1-flash-lite");
  assert.equal(DEFAULT_CONFIG.workerThinkingLevel, "MEDIUM");
});

test("buildGenerateContentUrl strips duplicate models/ prefix and buildWorkerRequestBody omits forbidden params", () => {
  const url = buildGenerateContentUrl("models/gemini-3.5-flash-lite", "AIzaKey+1");
  assert.ok(url.includes("/v1beta/models/gemini-3.5-flash-lite:generateContent"));
  assert.ok(!url.includes("models/models/"));
  assert.ok(url.includes("key=AIzaKey%2B1"));

  const body = buildWorkerRequestBody({
    task: "Write a quicksort function",
    taskType: "coding",
    pageContext: "URL: https://example.com",
    thinkingLevel: "high",
  });
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  assert.equal(body.generationConfig.responseMimeType, "application/json");
  assert.equal(body.generationConfig.frequencyPenalty, undefined);
  assert.equal(body.generationConfig.presencePenalty, undefined);
  assert.equal(body.generationConfig.temperature, undefined);
  assert.equal(body.generationConfig.topP, undefined);
  assert.equal(body.generationConfig.topK, undefined);
});

test("runComplexTask fails over to gemini-3.1-flash-lite on 429/503 and does not retry on 401/403", async () => {
  const calledUrls = [];
  const fetchFailover = async (url) => {
    calledUrls.push(url);
    if (calledUrls.length === 1) {
      return { ok: false, status: 429, text: async () => "rate limited" };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    summary: "I wrote the Python helper.",
                    output: "def hello():\n    return 'world'",
                    outputType: "code",
                    language: "python",
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const res = await runComplexTask({
    apiKey: "AIzaTest",
    task: "Write a hello helper",
    taskType: "coding",
    fetchImpl: fetchFailover,
  });
  assert.equal(res.success, true);
  assert.equal(res.modelUsed, "gemini-3.1-flash-lite");
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.outputType, "code");
  assert.equal(calledUrls.length, 2);
  assert.ok(calledUrls[0].includes("gemini-3.5-flash-lite"));
  assert.ok(calledUrls[1].includes("gemini-3.1-flash-lite"));

  // 401 / 403 must NOT retry
  let authCalls = 0;
  const authRes = await runComplexTask({
    apiKey: "bad-key",
    task: "Analyze table",
    fetchImpl: async () => {
      authCalls += 1;
      return { ok: false, status: 403, text: async () => "forbidden" };
    },
  });
  assert.equal(authRes.success, false);
  assert.equal(authRes.error_code, "ERR_PERMISSION_DENIED");
  assert.equal(authCalls, 1);
});

test("delegate_complex_task returns concise spoken summary with voiceMode speak", async () => {
  const hugeCode = "x = 1\n".repeat(2000);
  const registry = new ToolRegistry({
    onComplexTask: async () => ({
      success: true,
      status: "ok",
      summary: "Generated a 2,000-line Python script. Ready in the result card.",
      modelUsed: "gemini-3.5-flash-lite",
      outputType: "code",
      language: "python",
      outputLength: hugeCode.length,
      deliveryStatus: "shown_in_result_card",
    }),
  });

  const res = await registry.dispatch("delegate_complex_task", {
    task: "Generate a big script",
    task_type: "coding",
  });
  assert.equal(res.status, "ok");
  assert.equal(res.voiceMode, "speak");
  assert.equal(res.output, undefined);
  assert.ok(res.summary.includes("result card"));
  assert.equal(res.outputLength, hugeCode.length);
});

test("parseRawCodeResponse extracts summary, filename, language, and exact unescaped code", () => {
  const raw = [
    "<SUMMARY>Created a festive birthday wish HTML page with confetti.</SUMMARY>",
    "<FILENAME>birthday-wish.html</FILENAME>",
    "```html",
    "<!DOCTYPE html>",
    "<html>",
    "  <body>",
    "    <h1>Happy Birthday!</h1>",
    "  </body>",
    "</html>",
    "```",
  ].join("\n");

  const parsed = parseRawCodeResponse(raw, "html");
  assert.equal(parsed.summary, "Created a festive birthday wish HTML page with confetti.");
  assert.equal(parsed.filename, "birthday-wish.html");
  assert.equal(parsed.language, "html");
  assert.ok(parsed.code.startsWith("<!DOCTYPE html>\n"));
  assert.ok(parsed.code.includes("  <body>\n    <h1>Happy Birthday!</h1>\n  </body>"));
  assert.ok(parsed.code.endsWith("\n"));
});

test("normalizeCode expands tabs to 2 spaces, fixes CRLF, dedents outer margin, and preserves nesting", () => {
  const messy = "    \t<!DOCTYPE html>\r\n    \t<html>\r\n\r\n\r\n\r\n    \t\t<body>Hi</body>   \r\n    \t</html>\r\n";
  const clean = normalizeCode(messy, "html");
  assert.equal(clean, "<!DOCTYPE html>\n<html>\n\n  <body>Hi</body>\n</html>\n");
});

test("runRawCodeTask omits JSON mimeType & forbidden params and fails over cleanly", async () => {
  const body = buildRawCodeRequestBody({
    prompt: "Create a birthday page",
    language: "html",
    filename: "bday.html",
    thinkingLevel: "HIGH",
  });
  assert.equal(body.generationConfig.responseMimeType, undefined);
  assert.equal(body.generationConfig.frequencyPenalty, undefined);
  assert.equal(body.generationConfig.presencePenalty, undefined);
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "HIGH");

  let calls = 0;
  const res = await runRawCodeTask({
    apiKey: "AIzaTest",
    prompt: "Create a birthday page",
    language: "html",
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 503, text: async () => "unavailable" };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: "<SUMMARY>Built the page.</SUMMARY>\n<FILENAME>bday.html</FILENAME>\n```html\n<!DOCTYPE html>\n<html></html>\n```",
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });
  assert.equal(res.success, true);
  assert.equal(calls, 2);
  assert.equal(res.modelUsed, "gemini-3.1-flash-lite");
  assert.equal(res.filename, "bday.html");
  assert.equal(res.code, "<!DOCTYPE html>\n<html></html>\n");
});

test("write_code returns concise metadata and voiceMode speak (no raw code dump)", async () => {
  const registry = new ToolRegistry({
    onWriteCode: async () => ({
      success: true,
      status: "ok",
      summary: "Wrote birthday-wish.html and opened the result card.",
      filename: "birthday-wish.html",
      language: "html",
      modelUsed: "gemini-3.5-flash-lite",
      method: "card",
      outputLength: 4200,
      deliveryStatus: "shown_in_result_card",
    }),
  });
  const res = await registry.dispatch("write_code", {
    prompt: "Birthday wish page",
    language: "html",
  });
  assert.equal(res.status, "ok");
  assert.equal(res.voiceMode, "speak");
  assert.equal(res.filename, "birthday-wish.html");
  assert.equal(res.method, "card");
  assert.equal(res.code, undefined);
});
