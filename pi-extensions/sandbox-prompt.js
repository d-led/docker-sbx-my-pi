/**
 * Pi extension: Sandbox Prompt & Extension Rules
 *
 * Works alongside ~/.pi/agent/SYSTEM.md (which replaces Pi's stock system prompt) and
 * ~/.pi/agent/AGENTS.md (which replaces Docker Sandbox's auto-injected `sbx:guidance` block):
 *  - Maintains the user-level sandbox guidance in one place (`set.yaml`'s `agent-context@2`,
 *    wrapped in `my-pi:guidance` markers): replaces any `sbx:guidance` block in `contextFiles`
 *    at runtime (falling back to `/usr/share/sandbox/kit/set/kit.yaml`), strips HTML comment
 *    markers, and interpolates `${SANDBOX_NAME}` while preserving user text outside the markers.
 *  - Because replacing the system prompt via `SYSTEM.md` (`customPrompt`) causes Pi to skip
 *    `buildRules()`, forwards any non-stock third-party `toolGuidelines` / `promptGuidelines`
 *    into a structured `<extension_rules>` section so third-party extensions keep their guidance.
 *  - Mutates structured `systemPromptOptions` in-place on `before_agent_start`
 *    (never returning `{ systemPrompt }` / `forceSystemPrompt`) so pi-web's System panel, `.jsonl`
 *    transcripts, prompt caching, and sibling hooks like `builtin:mcp` (`<codemode>`) stay accurate.
 *
 * Set MY_PI_SANDBOX_PROMPT=0 to disable this extension.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SBX_GUIDANCE_RE = /<!--\s*sbx:guidance start\s*-->[\s\S]*?<!--\s*sbx:guidance end\s*-->/i;
const MY_PI_GUIDANCE_RE =
  /^([ \t]*)<!--\s*my-pi:guidance start\s*-->[ \t]*\r?\n([\s\S]*?)\r?\n\1<!--\s*my-pi:guidance end\s*-->[ \t]*$/im;
const SANDBOX_ENV_SECTION_RE =
  /^## Sandbox Environment[ \t]*\r?\n[\s\S]*?(?=(?:\r?\n){2,}#{1,2}[ \t]+\S|\r?\n#{1,2}[ \t]+\S|\s*(?![\s\S]))/m;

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

function replaceGuidanceInText(text, rendered) {
  if (SBX_GUIDANCE_RE.test(text)) {
    const withoutSbx = text.replace(SBX_GUIDANCE_RE, "");
    const next = SANDBOX_ENV_SECTION_RE.test(withoutSbx)
      ? withoutSbx.replace(SANDBOX_ENV_SECTION_RE, () => rendered)
      : text.replace(SBX_GUIDANCE_RE, () => rendered);
    return next.replace(/\n{3,}/g, "\n\n").trim();
  }
  if (MY_PI_GUIDANCE_RE.test(text)) {
    return text
      .replace(MY_PI_GUIDANCE_RE, () => rendered)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  if (SANDBOX_ENV_SECTION_RE.test(text)) {
    return text
      .replace(SANDBOX_ENV_SECTION_RE, () => rendered)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  return null;
}

function resolveGuidanceTemplate(text, { kitPath = DEFAULT_KIT_PATH, fallbackToBundled = true } = {}) {
  const sbxMatch = SBX_GUIDANCE_RE.exec(text);
  if (sbxMatch) {
    return extractMyPiGuidance(sbxMatch[0]) || (fallbackToBundled ? loadBundledGuidance(kitPath) : null);
  }
  if (MY_PI_GUIDANCE_RE.test(text)) {
    return extractMyPiGuidance(text) || (fallbackToBundled ? loadBundledGuidance(kitPath) : null);
  }
  if (SANDBOX_ENV_SECTION_RE.test(text)) {
    return fallbackToBundled ? loadBundledGuidance(kitPath) : null;
  }
  return null;
}

export function syncAgentsFile({
  agentsPath = DEFAULT_AGENTS_PATH,
  kitPath = DEFAULT_KIT_PATH,
  sandboxName = process.env.SANDBOX_NAME,
  guidance = null,
} = {}) {
  if (!fs.existsSync(agentsPath)) return false;
  const cur = fs.readFileSync(agentsPath, "utf8");
  const hasGuidanceTarget =
    SBX_GUIDANCE_RE.test(cur) || MY_PI_GUIDANCE_RE.test(cur) || SANDBOX_ENV_SECTION_RE.test(cur);
  if (!hasGuidanceTarget) return false;
  const template =
    typeof guidance === "string" && guidance.trim()
      ? guidance
      : resolveGuidanceTemplate(cur, { kitPath, fallbackToBundled: true });
  if (!template) return false;
  const rendered = renderGuidance(template, sandboxName);
  const next = replaceGuidanceInText(cur, rendered);
  if (next === null) return false;
  const finalText = next + "\n";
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

export function replaceSandboxGuidance(
  file,
  { kitPath = DEFAULT_KIT_PATH, sandboxName = process.env.SANDBOX_NAME } = {}
) {
  if (!file || typeof file.content !== "string") return file;
  let content = file.content;
  const hasMarkers = SBX_GUIDANCE_RE.test(content) || MY_PI_GUIDANCE_RE.test(content);
  if (hasMarkers) {
    const template = resolveGuidanceTemplate(content, {
      kitPath,
      fallbackToBundled: SBX_GUIDANCE_RE.test(content),
    });
    if (!template) return file;
    const next = replaceGuidanceInText(content, renderGuidance(template, sandboxName));
    if (next !== null) content = next;
  } else if (SANDBOX_ENV_SECTION_RE.test(content)) {
    content = content
      .replace(SANDBOX_ENV_SECTION_RE, (section) => renderGuidance(section, sandboxName))
      .trim();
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

export function applySandboxPromptOptions(options) {
  if (!options || typeof options !== "object") return false;
  if (options.forceSystemPrompt !== undefined) return false;

  let changed = false;

  if (Array.isArray(options.contextFiles)) {
    for (let i = 0; i < options.contextFiles.length; i++) {
      const next = replaceSandboxGuidance(options.contextFiles[i]);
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

export default function sandboxPromptExtension(pi) {
  pi.on("before_agent_start", (event) => {
    if (process.env.MY_PI_SANDBOX_PROMPT === "0") return undefined;
    applySandboxPromptOptions(event.systemPromptOptions);
    return undefined;
  });
}
