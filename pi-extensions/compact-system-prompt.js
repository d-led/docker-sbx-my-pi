/**
 * Pi extension: Compact Sandbox Guidance & Extension Rules
 *
 * Works alongside Pi's native ~/.pi/agent/SYSTEM.md and compacted ~/.pi/agent/AGENTS.md:
 *  - Compresses Docker Sandbox's auto-injected `sbx:guidance` block (~20.7 KB) in `contextFiles`
 *    in-place if `sbx` ever re-injects or expands it, preserving workspace/project AGENTS.md files
 *    and any user text outside the markers verbatim.
 *  - Maintains the user-level prompt in a single place (`set.yaml`'s `agent-context@2`, wrapped in
 *    `my-pi:guidance` markers): extracts it from `AGENTS.md` (falling back to the built kit
 *    descriptor `/usr/share/sandbox/kit/set/kit.yaml`) and interpolates `${SANDBOX_NAME}` at runtime.
 *  - When a custom SYSTEM.md (`customPrompt`) is active, Pi skips `buildRules()`; this extension
 *    forwards any non-stock third-party `toolGuidelines` / `promptGuidelines` into a structured
 *    `<extension_rules>` section so third-party extensions keep their guidance.
 *  - Mutates structured `systemPromptOptions` in-place on `before_agent_start`
 *    (never returning `{ systemPrompt }` / `forceSystemPrompt`) so pi-web's System panel, `.jsonl`
 *    transcripts, prompt caching, and sibling hooks like `builtin:mcp` (`<codemode>`) stay accurate.
 *
 * Set MY_PI_COMPACT_PROMPT=0 to disable this extension. To restore Pi's stock coding-harness
 * preamble, remove or rename ~/.pi/agent/SYSTEM.md.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SBX_START = "<!-- sbx:" + "guidance start -->";
const SBX_END = "<!-- sbx:" + "guidance end -->";
const MY_PI_START = "<!-- my-pi:" + "guidance start -->";
const MY_PI_END = "<!-- my-pi:" + "guidance end -->";

const SBX_GUIDANCE_RE = /<!--\s*sbx:guidance start\s*-->[\s\S]*?<!--\s*sbx:guidance end\s*-->/i;
const MY_PI_GUIDANCE_RE =
  /^([ \t]*)<!--\s*my-pi:guidance start\s*-->[ \t]*\r?\n([\s\S]*?)\r?\n\1<!--\s*my-pi:guidance end\s*-->[ \t]*$/im;

const DEFAULT_KIT_PATH = "/usr/share/sandbox/kit/set/kit.yaml";
const DEFAULT_AGENTS_PATH = path.join(os.homedir(), ".pi", "agent", "AGENTS.md");

let cachedBundledGuidance;

export function extractMyPiGuidance(text) {
  if (typeof text !== "string") return null;
  const match = MY_PI_GUIDANCE_RE.exec(text);
  if (!match) return null;
  const indent = match[1] || "";
  const body = match[2]
    .split(/\r?\n/)
    .map((line) => (indent && line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n")
    .trim();
  return body || null;
}

export function loadBundledGuidance(kitPath = DEFAULT_KIT_PATH) {
  if (kitPath === DEFAULT_KIT_PATH && cachedBundledGuidance !== undefined) {
    return cachedBundledGuidance;
  }
  let result = null;
  try {
    result = extractMyPiGuidance(fs.readFileSync(kitPath, "utf8"));
  } catch {
    result = null;
  }
  if (kitPath === DEFAULT_KIT_PATH) {
    cachedBundledGuidance = result;
  }
  return result;
}

export function renderGuidance(template, sandboxName = process.env.SANDBOX_NAME) {
  if (typeof template !== "string") return "";
  const name = String(sandboxName || "").trim();
  if (!name) return template.trim();
  return template.replace(/\$\{SANDBOX_NAME\}|\$SANDBOX_NAME\b/g, name).trim();
}

export function syncAgentsFile({
  agentsPath = DEFAULT_AGENTS_PATH,
  kitPath = DEFAULT_KIT_PATH,
  sandboxName = process.env.SANDBOX_NAME,
} = {}) {
  if (!fs.existsSync(agentsPath)) return false;
  const cur = fs.readFileSync(agentsPath, "utf8");
  const sbxMatch = SBX_GUIDANCE_RE.exec(cur);
  if (!sbxMatch) return false;
  const template = extractMyPiGuidance(sbxMatch[0]) || loadBundledGuidance(kitPath);
  if (!template) return false;
  const rendered = renderGuidance(template, sandboxName);
  const block = [SBX_START, MY_PI_START, rendered, MY_PI_END, SBX_END].join("\n");
  const next = cur.replace(SBX_GUIDANCE_RE, () => block);
  const finalText = next.endsWith("\n") ? next : next + "\n";
  if (finalText === cur) return false;
  fs.writeFileSync(agentsPath, finalText, "utf8");
  return true;
}

const STOCK_RULE_PREFIXES = [
  "Use bash for file operations",
  "Use bash or PowerShell for file operations",
  "Use PowerShell for file operations",
  "Use read to examine files instead of cat or sed",
  "You can inspect PI_* environment variables",
  "Use edit for targeted changes",
  "Each edits[].oldText must exactly and uniquely match",
  "Use write only for new files or complete rewrites",
  "Use codemode to batch independent tool calls",
  "Be concise in your responses",
  "Show file paths clearly when working with files",
];

function isStockRule(rule) {
  const trimmed = String(rule || "").trim();
  return STOCK_RULE_PREFIXES.some((p) => trimmed.startsWith(p));
}

export function compressContextFile(
  file,
  { kitPath = DEFAULT_KIT_PATH, sandboxName = process.env.SANDBOX_NAME } = {}
) {
  if (!file || typeof file.content !== "string") return file;
  let content = file.content;
  const sbxMatch = SBX_GUIDANCE_RE.exec(content);
  if (sbxMatch) {
    const template = extractMyPiGuidance(sbxMatch[0]) || loadBundledGuidance(kitPath);
    if (!template) return file;
    const rendered = renderGuidance(template, sandboxName);
    content = content.replace(SBX_GUIDANCE_RE, () => rendered).trim();
  } else if (MY_PI_GUIDANCE_RE.test(content)) {
    const template = extractMyPiGuidance(content);
    if (template) {
      const rendered = renderGuidance(template, sandboxName);
      content = content.replace(MY_PI_GUIDANCE_RE, () => rendered).trim();
    }
  }
  return content === file.content ? file : { ...file, content };
}

function collectExtraRules(options) {
  const selectedTools = Array.isArray(options.selectedTools) ? options.selectedTools : [];
  const hiddenTools = Array.isArray(options.hiddenTools) ? options.hiddenTools : [];
  const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));
  const rules = [];
  const seen = new Set();
  const add = (rule) => {
    const trimmed = String(rule || "").trim();
    if (!trimmed || seen.has(trimmed) || isStockRule(trimmed)) return;
    seen.add(trimmed);
    rules.push(trimmed);
  };
  for (const name of declaredTools) {
    for (const rule of options.toolGuidelines?.[name] || []) add(rule);
  }
  for (const rule of options.promptGuidelines || []) add(rule);
  return rules;
}

export function compactSystemPromptOptions(options) {
  if (!options || typeof options !== "object") return false;
  if (options.forceSystemPrompt !== undefined) return false;

  let changed = false;

  if (Array.isArray(options.contextFiles)) {
    for (let i = 0; i < options.contextFiles.length; i++) {
      const next = compressContextFile(options.contextFiles[i]);
      if (next !== options.contextFiles[i]) {
        options.contextFiles[i] = next;
        changed = true;
      }
    }
  }

  if (options.customPrompt) {
    if (!options.sections || typeof options.sections !== "object") {
      options.sections = {};
    }
    const extraRules = collectExtraRules(options);
    if (extraRules.length > 0) {
      const rendered = extraRules.map((r) => `- ${r}`).join("\n");
      if (options.sections.extension_rules !== rendered) {
        options.sections.extension_rules = rendered;
        changed = true;
      }
    } else if (options.sections.extension_rules !== undefined) {
      delete options.sections.extension_rules;
      changed = true;
    }
  }

  return changed;
}

export default function compactSystemPromptExtension(pi) {
  pi.on("before_agent_start", (event) => {
    if (process.env.MY_PI_COMPACT_PROMPT === "0") return undefined;
    compactSystemPromptOptions(event.systemPromptOptions);
    return undefined;
  });
}
