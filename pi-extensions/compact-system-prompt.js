/**
 * Pi extension: Compact Personal-Assistant System Prompt
 *
 * Compresses Pi's default coding-harness boilerplate (~2.4 KB) and Docker Sandbox's
 * auto-injected ~/.pi/agent/AGENTS.md guidance (~20.7 KB covering .NET Aspire, nvm,
 * sdkman, IPv6 dual-stack, etc.) into a concise personal-assistant system prompt
 * (~1.6 KB total, saving ~5,000+ tokens on every session).
 *
 * Preserves 100% verbatim:
 *  - Explicit custom SYSTEM.md / --system-prompt overrides (extension becomes a no-op)
 *  - Workspace/project AGENTS.md files and any user text outside sbx:guidance markers
 *  - APPEND_SYSTEM.md (including edits from pi-web-voice's System Prompt tab)
 *  - Active tools, skills, model identity, cwd, and custom/codemode sections
 *
 * Set MY_PI_COMPACT_PROMPT=0 to disable and restore the stock prompt.
 */

const SBX_GUIDANCE_RE = /<!--\s*sbx:guidance start\s*-->[\s\S]*?<!--\s*sbx:guidance end\s*-->/i;

const COMPACT_PREAMBLE =
  "You are a personal assistant running inside Pi in a Linux sandbox. Help with research, files, documents, web browsing, and coding.";

const COMPACT_SBX_GUIDANCE = `## Sandbox Environment
- Persistent env: append exports to \`/etc/sandbox-persistent.sh\` (never shell completions); use \`bash -lc\` if \`PATH\` looks stale.
- Host commands: always substitute \`$SANDBOX_NAME\` (never placeholders).
- Network: outbound HTTP 403s come from the sandbox firewall; read the response body and tell the user the required host \`sbx policy\` action. Reach host localhost services via \`host.docker.internal:<port>\`.
- Expose services: bind \`0.0.0.0\` and ask the user to run \`sbx port publish $SANDBOX_NAME <port>:<port>\`.
- Git & auth: HTTPS Git/GitHub and LLM API auth are proxy-injected (ignore \`gh auth status\`, never print API sentinels or run \`pi auth login\`). Commit/push directly from the sandbox; workspace is host-mounted (clone mode only if \`/run/sandbox/source\` exists).
- Packages & skills: install packages with passwordless \`sudo apt-get update && sudo apt-get install -y <pkg>\`; skills live in \`~/.agents/skills\`.
- Web browsing: use \`host-browser\` MCP (host Chrome CDP), never launch an in-sandbox browser. On CAPTCHA/bot checks, never click them — keep the tab open, ask the user to verify, and continue other work in new tabs. Reject/minimize cookie pop-ups before screenshots.`;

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
  return { ...file, content: compressed };
}

function renderTools(declaredTools, toolSnippets) {
  const visible = declaredTools.filter((name) => Boolean(toolSnippets?.[name]));
  if (!visible.length) return "(none)";
  return visible.map((name) => `- ${name}: ${toolSnippets[name]}`).join("\n");
}

function renderCompactRules(declaredTools, toolGuidelines, promptGuidelines) {
  const rules = [];
  const seen = new Set();
  const add = (r) => {
    const t = String(r || "").trim();
    if (!t || seen.has(t)) return;
    seen.add(t);
    rules.push(t);
  };

  const has = (t) => declaredTools.includes(t);
  const fileTools = ["read", "edit", "write"].filter(has);
  const parts = [];
  if (fileTools.length) parts.push(`${fileTools.join("/")} for files`);
  if (has("bash")) parts.push("bash (rg, fd) for commands/search");
  if (has("codemode")) parts.push("codemode to batch independent tool calls");
  if (parts.length) add(`Use ${parts.join(", ")}.`);

  add("Be direct and concise; cite exact file paths when referencing files.");

  for (const name of declaredTools) {
    for (const rule of toolGuidelines?.[name] || []) {
      if (!isStockRule(rule)) add(rule);
    }
  }
  for (const rule of promptGuidelines || []) {
    if (!isStockRule(rule)) add(rule);
  }
  return rules.map((r) => `- ${r}`).join("\n");
}

function extractSection(fullPrompt, tag) {
  if (typeof fullPrompt !== "string") return "";
  const re = new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`);
  const m = re.exec(fullPrompt);
  return m ? m[1] : "";
}

export function buildCompactSystemPrompt(options, currentSystemPrompt = "") {
  if (!options || typeof options !== "object") return undefined;
  if (options.customPrompt || options.forceSystemPrompt !== undefined) return undefined;

  const selectedTools = Array.isArray(options.selectedTools) ? options.selectedTools : [];
  const hiddenTools = Array.isArray(options.hiddenTools) ? options.hiddenTools : [];
  const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));

  const sections = [COMPACT_PREAMBLE];
  const pushTag = (name, body) => {
    const text = String(body || "").trim();
    if (text) sections.push(`<${name}>\n${text}\n</${name}>`);
  };

  pushTag("tools", renderTools(declaredTools, options.toolSnippets));
  pushTag("rules", renderCompactRules(declaredTools, options.toolGuidelines, options.promptGuidelines));

  if (options.appendSystemPrompt && String(options.appendSystemPrompt).trim()) {
    pushTag("addendum", options.appendSystemPrompt);
  }

  const contextFiles = Array.isArray(options.contextFiles)
    ? options.contextFiles.map(compressContextFile).filter((f) => f && String(f.content || "").trim())
    : [];
  if (contextFiles.length) {
    const rendered = contextFiles
      .map(({ path: p, content }) => `<project_instructions path="${p}">\n${content}\n</project_instructions>`)
      .join("\n\n");
    pushTag("project_context", rendered);
  }

  // Preserve Pi's formatted <skills> section if present in the built prompt.
  const skillsSection = extractSection(currentSystemPrompt, "skills");
  if (skillsSection) {
    pushTag("skills", skillsSection);
  }

  if (options.model) {
    const { id, name, provider } = options.model;
    const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
    pushTag("model", `You are powered by ${name} (${details}).`);
  }

  if (options.cwd) {
    pushTag("cwd", String(options.cwd).replace(/\\/g, "/"));
  }

  if (options.sections && typeof options.sections === "object") {
    for (const [name, content] of Object.entries(options.sections)) {
      if (content) pushTag(name, content);
    }
  }

  // Preserve any note appended by an earlier extension (e.g. native-pdf.js).
  const nativePdfLine =
    typeof currentSystemPrompt === "string"
      ? currentSystemPrompt
          .split("\n")
          .find((l) => l.startsWith("Native PDF support is active:"))
      : "";
  if (nativePdfLine) {
    sections.push(nativePdfLine);
  }

  return sections.join("\n\n");
}

export default function compactSystemPromptExtension(pi) {
  pi.on("before_agent_start", (event) => {
    if (process.env.MY_PI_COMPACT_PROMPT === "0") return undefined;
    const next = buildCompactSystemPrompt(event.systemPromptOptions, event.systemPrompt);
    if (!next || next === event.systemPrompt) return undefined;
    return { systemPrompt: next };
  });
}
