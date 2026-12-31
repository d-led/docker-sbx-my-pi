/**
 * Pi extension: Compact Sandbox Guidance & Extension Rules
 *
 * Works alongside Pi's native ~/.pi/agent/SYSTEM.md and compacted ~/.pi/agent/AGENTS.md:
 *  - Compresses Docker Sandbox's auto-injected `<!-- sbx:guidance start -->...<!-- sbx:guidance end -->`
 *    block (~20.7 KB) in `contextFiles` in-place if `sbx` ever re-injects or expands it, preserving
 *    workspace/project AGENTS.md files and any user text outside the markers verbatim.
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

const SBX_GUIDANCE_RE = /<!--\s*sbx:guidance start\s*-->[\s\S]*?<!--\s*sbx:guidance end\s*-->/i;

export const COMPACT_SBX_GUIDANCE = `## Sandbox Environment
- Persistent env: append exports to \`/etc/sandbox-persistent.sh\` (never shell completions); use \`bash -lc\` if \`PATH\` looks stale.
- Host commands: always substitute \`$SANDBOX_NAME\` (never placeholders).
- Network: outbound HTTP 403s come from the sandbox firewall; read the response body and tell the user the required host \`sbx policy\` action. Reach host localhost services via \`host.docker.internal:<port>\`.
- Expose services: bind \`0.0.0.0\` and ask the user to run \`sbx port publish $SANDBOX_NAME <port>:<port>\`.
- Git & auth: HTTPS Git/GitHub and LLM API auth are proxy-injected (ignore \`gh auth status\`, never print API sentinels or run \`pi auth login\`). Commit/push directly from the sandbox; workspace is host-mounted (clone mode only if \`/run/sandbox/source\` exists).
- Packages & skills: install packages with passwordless \`sudo apt-get update && sudo apt-get install -y <pkg>\`; skills live in \`~/.agents/skills\`.
- Web browsing: use \`host-browser\` MCP (host Chrome CDP), never launch an in-sandbox browser. On CAPTCHA/bot checks, never click them — keep the tab open, ask the user to verify, and continue other work in new tabs. Reject, minimize or at least accept cookie pop-ups.`;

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

export function compressContextFile(file) {
  if (!file || typeof file.content !== "string") return file;
  if (!SBX_GUIDANCE_RE.test(file.content)) return file;
  const compressed = file.content.replace(SBX_GUIDANCE_RE, COMPACT_SBX_GUIDANCE).trim();
  return compressed === file.content ? file : { ...file, content: compressed };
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
