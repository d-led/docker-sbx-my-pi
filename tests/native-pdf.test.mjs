import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { attachPdfsToPayload, getCwdStageBucket, syncNativePdfSection } from "../pi-extensions/native-pdf.js";

function makePdf(text) {
  return Buffer.from(`%PDF-1.4\n% ${text}\n%%EOF\n`, "utf8");
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-pdf-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("OpenAI Responses attaches two same-named PDFs from different paths", (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "a"));
  fs.mkdirSync(path.join(root, "b"));
  fs.writeFileSync(path.join(root, "a", "report.pdf"), makePdf("alpha"));
  fs.writeFileSync(path.join(root, "b", "report.pdf"), makePdf("beta"));
  const payload = {
    model: "test",
    input: [
      {
        role: "user",
        content: [{ type: "input_text", text: "Compare @a/report.pdf with @b/report.pdf" }],
      },
    ],
  };
  const result = attachPdfsToPayload(payload, "openai-responses", root);
  assert.ok(result);
  const files = result.input[0].content.filter((block) => block.type === "input_file");
  assert.equal(files.length, 2);
  const data = files.map((f) => f.file_data);
  assert.equal(new Set(data).size, 2);
  assert.ok(data.some((d) => d.includes(makePdf("alpha").toString("base64"))));
  assert.ok(data.some((d) => d.includes(makePdf("beta").toString("base64"))));
});

test("OpenAI Responses attaches each PDF once across conversation history", (t) => {
  const root = tempDir(t);
  const a = path.join(root, "a.pdf");
  const b = path.join(root, "b.pdf");
  fs.writeFileSync(a, makePdf("alpha"));
  fs.writeFileSync(b, makePdf("beta"));
  const input = [];
  for (let i = 0; i < 8; i++) {
    input.push({ role: "user", content: [{ type: "input_text", text: "Consider @a.pdf carefully" }] });
    input.push({ role: "assistant", content: [{ type: "output_text", text: "ok" }] });
  }
  input.push({ role: "user", content: [{ type: "input_text", text: "Now compare @b.pdf" }] });
  const result = attachPdfsToPayload({ model: "test", input }, "openai-responses", root);
  assert.ok(result);
  const files = result.input.flatMap((item) =>
    Array.isArray(item.content) ? item.content.filter((block) => block.type === "input_file") : []
  );
  assert.equal(files.length, 2);
  const data = files.map((f) => f.file_data);
  assert.ok(data.some((d) => d.includes(makePdf("alpha").toString("base64"))));
  assert.ok(data.some((d) => d.includes(makePdf("beta").toString("base64"))));
});

test("native PDF mentions respect max count without attaching extras", (t) => {
  const root = tempDir(t);
  const mentions = [];
  for (let i = 0; i < 5; i++) {
    const p = path.join(root, `file${i}.pdf`);
    fs.writeFileSync(p, makePdf(`file-${i}`));
    mentions.push(`@file${i}.pdf`);
  }
  process.env.PI_NATIVE_PDF_MAX_COUNT = "2";
  t.after(() => {
    delete process.env.PI_NATIVE_PDF_MAX_COUNT;
  });
  const payload = {
    model: "test",
    input: [{ role: "user", content: [{ type: "input_text", text: mentions.join(" ") }] }],
  };
  const result = attachPdfsToPayload(payload, "openai-responses", root);
  assert.ok(result);
  const files = result.input[0].content.filter((block) => block.type === "input_file");
  assert.equal(files.length, 2);
});

test("native PDF existing blocks do not consume new-attachment reservation slots", (t) => {
  const root = tempDir(t);
  const files = ["a.pdf", "b.pdf", "c.pdf"].map((name, i) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, makePdf(`pdf-${i}`));
    return p;
  });
  const existingData = `data:application/pdf;base64,${fs.readFileSync(files[0]).toString("base64")}`;
  process.env.PI_NATIVE_PDF_MAX_COUNT = "2";
  t.after(() => {
    delete process.env.PI_NATIVE_PDF_MAX_COUNT;
  });
  const payload = {
    model: "test",
    input: [
      {
        role: "user",
        content: [
          { type: "input_file", filename: "a.pdf", file_data: existingData },
          { type: "input_text", text: "Attach @a.pdf @b.pdf @c.pdf" },
        ],
      },
    ],
  };
  const result = attachPdfsToPayload(payload, "openai-responses", root);
  assert.ok(result);
  const filesAdded = result.input[0].content.filter((block) => block.type === "input_file");
  assert.equal(filesAdded.length, 3);
  assert.equal(new Set(filesAdded.map((block) => block.file_data)).size, 3);
});

test("native PDF staged lookup accepts filenames beginning with two dots", (t) => {
  const root = tempDir(t);
  const cwd = path.join(root, "workspace");
  const stageRoot = path.join(root, "stage");
  fs.mkdirSync(cwd);
  const bucket = path.join(stageRoot, getCwdStageBucket(cwd));
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(path.join(bucket, "..report.pdf"), makePdf("dots"));
  const payload = {
    model: "test",
    input: [
      {
        role: "user",
        content: [{ type: "input_text", text: "Read @..report.pdf" }],
      },
    ],
  };
  process.env.PI_NATIVE_PDF_STAGE_DIR = stageRoot;
  t.after(() => {
    delete process.env.PI_NATIVE_PDF_STAGE_DIR;
  });
  const result = attachPdfsToPayload(payload, "openai-responses", cwd);
  assert.ok(result);
  const files = result.input[0].content.filter((block) => block.type === "input_file");
  assert.equal(files.length, 1);
});

test("OpenAI Chat Completions keeps parallel tool results before synthetic PDF user messages", (t) => {
  const root = tempDir(t);
  const p1 = path.join(root, "first.pdf");
  const p2 = path.join(root, "second.pdf");
  fs.writeFileSync(p1, makePdf("first"));
  fs.writeFileSync(p2, makePdf("second"));
  const marker = (filePath, name) =>
    `[native-pdf: ${filePath}]\nPDF "${name}" (1 KB) is attached natively to your model input.`;
  const payload = {
    model: "test",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: p1 }) },
          },
          {
            id: "call_2",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: p2 }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: marker(p1, "first.pdf") },
      { role: "tool", tool_call_id: "call_2", content: marker(p2, "second.pdf") },
    ],
  };
  const result = attachPdfsToPayload(payload, "openai-completions", root);
  assert.ok(result);
  assert.deepEqual(
    result.messages.map((m) => m.role),
    ["assistant", "tool", "tool", "user", "user"]
  );
  assert.equal(result.messages[1].tool_call_id, "call_1");
  assert.equal(result.messages[2].tool_call_id, "call_2");
  for (const msg of result.messages.slice(3)) {
    assert.equal(msg.role, "user");
    assert.equal(msg.content[1].type, "file");
    assert.match(msg.content[1].file.file_data, /^data:application\/pdf;base64,/);
  }
});

test("Anthropic Messages attaches mentioned and read-tool PDFs", (t) => {
  const root = tempDir(t);
  const p = path.join(root, "spec.pdf");
  fs.writeFileSync(p, makePdf("spec"));
  const payload = {
    model: "claude-test",
    messages: [
      { role: "user", content: "Inspect @spec.pdf" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "read", input: { path: p } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: `[native-pdf: ${p}]\nPDF "spec.pdf" (1 KB) is attached natively to your model input.`,
          },
        ],
      },
    ],
  };
  const result = attachPdfsToPayload(payload, "anthropic-messages", root);
  assert.ok(result);
  assert.equal(result.messages[0].content[1].type, "document");
  assert.equal(result.messages[0].content[1].source.media_type, "application/pdf");
  // Duplicate read of the same PDF should not attach a second copy.
  assert.equal(typeof result.messages[2].content[0].content, "string");
});

test("Google Generative AI attaches mentioned PDFs and read functionResponses", (t) => {
  const root = tempDir(t);
  const p1 = path.join(root, "one.pdf");
  const p2 = path.join(root, "two.pdf");
  fs.writeFileSync(p1, makePdf("one"));
  fs.writeFileSync(p2, makePdf("two"));
  const payload = {
    contents: [
      { role: "user", parts: [{ text: "Check @one.pdf" }] },
      { role: "model", parts: [{ functionCall: { id: "g1", name: "read", args: { path: p2 } } }] },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "g1",
              name: "read",
              response: {
                output: `[native-pdf: ${p2}]\nPDF "two.pdf" (1 KB) is attached natively to your model input.`,
              },
            },
          },
        ],
      },
    ],
  };
  const result = attachPdfsToPayload(payload, "google-generative-ai", root);
  assert.ok(result);
  assert.equal(result.contents[0].parts[1].inlineData.mimeType, "application/pdf");
  assert.equal(result.contents[2].parts[1].inlineData.mimeType, "application/pdf");
});

test("syncNativePdfSection toggles native_pdf section based on model capability", () => {
  const options = { sections: {} };
  assert.equal(syncNativePdfSection(options, { api: "openai-responses", input: ["image"] }), true);
  assert.equal(typeof options.sections.native_pdf, "string");
  assert.equal(syncNativePdfSection(options, { api: "openai-responses", input: ["image"] }), false);
  assert.equal(syncNativePdfSection(options, { api: "openai-responses", input: ["text"] }), true);
  assert.equal(options.sections.native_pdf, undefined);
});
