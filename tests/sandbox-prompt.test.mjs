import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  applySandboxPromptOptions,
  extractMyPiGuidance,
  renderGuidance,
  replaceSandboxGuidance,
  syncAgentsFile,
} from "../pi-extensions/sandbox-prompt.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-prompt-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("extractMyPiGuidance strips block indentation and renders SANDBOX_NAME", () => {
  const text = [
    "  <!-- my-pi:guidance start -->",
    "  ## Sandbox Environment",
    "  Use ${SANDBOX_NAME} or $SANDBOX_NAME.",
    "  <!-- my-pi:guidance end -->",
  ].join("\n");
  const extracted = extractMyPiGuidance(text);
  assert.equal(extracted, "## Sandbox Environment\nUse ${SANDBOX_NAME} or $SANDBOX_NAME.");
  assert.equal(renderGuidance(extracted, "my-pi-dev"), "## Sandbox Environment\nUse my-pi-dev or my-pi-dev.");
});

test("syncAgentsFile updates sbx:guidance, my-pi:guidance, and markerless sections using explicit guidance", (t) => {
  const dir = tempDir(t);
  const agentsPath = path.join(dir, "AGENTS.md");
  const override = "## Sandbox Environment\nUpdated for ${SANDBOX_NAME}.";

  // 1. sbx:guidance markers (followed by another heading section so re-sync stays bounded)
  fs.writeFileSync(
    agentsPath,
    "User top\n<!-- sbx:guidance start -->\nOld sbx\n<!-- sbx:guidance end -->\n\n## Notes\nUser bottom\n"
  );
  assert.equal(syncAgentsFile({ agentsPath, sandboxName: "alpha", guidance: override }), true);
  assert.equal(
    fs.readFileSync(agentsPath, "utf8"),
    "User top\n## Sandbox Environment\nUpdated for alpha.\n\n## Notes\nUser bottom\n"
  );
  // Idempotent on second call
  assert.equal(syncAgentsFile({ agentsPath, sandboxName: "alpha", guidance: override }), false);

  // 2. my-pi:guidance markers
  fs.writeFileSync(agentsPath, "Intro\n<!-- my-pi:guidance start -->\nOld\n<!-- my-pi:guidance end -->\n");
  assert.equal(syncAgentsFile({ agentsPath, sandboxName: "beta", guidance: override }), true);
  assert.equal(fs.readFileSync(agentsPath, "utf8"), "Intro\n## Sandbox Environment\nUpdated for beta.\n");

  // 3. Markerless ## Sandbox Environment section preserves following sections
  fs.writeFileSync(agentsPath, "Header\n\n## Sandbox Environment\nStale info\n\n## Other\nKeep me\n");
  assert.equal(syncAgentsFile({ agentsPath, sandboxName: "gamma", guidance: override }), true);
  assert.equal(
    fs.readFileSync(agentsPath, "utf8"),
    "Header\n\n## Sandbox Environment\nUpdated for gamma.\n\n## Other\nKeep me\n"
  );

  // 4. Unrelated AGENTS.md is never modified
  const unrelated = "# Custom Project Instructions\nDo not touch.\n";
  fs.writeFileSync(agentsPath, unrelated);
  assert.equal(syncAgentsFile({ agentsPath, sandboxName: "gamma", guidance: override }), false);
  assert.equal(fs.readFileSync(agentsPath, "utf8"), unrelated);
});

test("replaceSandboxGuidance strips markers and uses bundled kit guidance when needed", (t) => {
  const dir = tempDir(t);
  const kitPath = path.join(dir, "kit.yaml");
  fs.writeFileSync(
    kitPath,
    "    <!-- my-pi:guidance start -->\n    - Run inside ${SANDBOX_NAME}\n    <!-- my-pi:guidance end -->\n"
  );
  const replaced = replaceSandboxGuidance(
    { path: "AGENTS.md", content: "Prefix\n<!-- sbx:guidance start -->\nold\n<!-- sbx:guidance end -->\n" },
    { kitPath, sandboxName: "sbx-1" }
  );
  assert.equal(replaced.content, "Prefix\n- Run inside sbx-1");
});

test("applySandboxPromptOptions forwards only non-stock extension rules", () => {
  const options = {
    customPrompt: "<rules></rules>",
    selectedTools: ["read", "custom_tool", "hidden_tool"],
    hiddenTools: ["hidden_tool"],
    toolGuidelines: {
      read: ["Use read to examine files instead of cat or sed"],
      custom_tool: ["Use custom_tool for widgets."],
      hidden_tool: ["Should stay hidden."],
    },
    promptGuidelines: ["Be concise in your responses", "Custom global guideline."],
    sections: {},
  };
  assert.equal(applySandboxPromptOptions(options), true);
  assert.equal(
    options.sections.extension_rules,
    "- Use custom_tool for widgets.\n- Custom global guideline."
  );

  // Clears extension_rules when no extra rules remain
  options.toolGuidelines = {};
  options.promptGuidelines = [];
  assert.equal(applySandboxPromptOptions(options), true);
  assert.equal(options.sections.extension_rules, undefined);
});
