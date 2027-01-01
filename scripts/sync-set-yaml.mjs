#!/usr/bin/env node
// Sync or verify the standalone JS/MJS sources embedded as heredocs in set.yaml.
//
// Usage:
//   node scripts/sync-set-yaml.mjs           # update drifted blocks in set.yaml
//   node scripts/sync-set-yaml.mjs --check   # exit 1 if any block differs from source

import fs from "node:fs";

const EMBEDDED_FILES = [
  ["HOST_BROWSER_CDP_MCP_EOF", "host-browser-cdp-mcp.mjs"],
  ["PI_WEB_PDF_PROXY_EOF", "pi-web-pdf-proxy.mjs"],
  ["SANDBOX_PROMPT_EXT_EOF", "pi-extensions/sandbox-prompt.js"],
  ["NATIVE_PDF_EXT_EOF", "pi-extensions/native-pdf.js"],
];

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const yamlPath = args.find((a) => !a.startsWith("-")) ?? "set.yaml";

const rawYaml = fs.readFileSync(yamlPath, "utf8");
const eol = rawYaml.includes("\r\n") ? "\r\n" : "\n";
let yaml = rawYaml.replace(/\r\n/g, "\n");

const drifted = [];
for (const [marker, filePath] of EMBEDDED_FILES) {
  const re = new RegExp(`^([ \\t]*cat <<'${marker}' > [^\\n]+\\n)([\\s\\S]*?)(\\n([ \\t]*)${marker})$`, "m");
  const m = re.exec(yaml);
  if (!m) {
    console.error(`Missing embedded block ${marker} in ${yamlPath}`);
    process.exit(1);
  }
  const indent = m[4];
  const embedded = m[2]
    .split("\n")
    .map((line) => (indent && line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n")
    .replace(/\n$/, "");
  const standalone = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (embedded !== standalone) {
    drifted.push({ marker, filePath, match: m[0], header: m[1], footer: m[3], indent, standalone });
  }
}

if (drifted.length === 0) {
  console.log(`All embedded files in ${yamlPath} match standalone sources.`);
  process.exit(0);
}

if (checkOnly) {
  for (const item of drifted) {
    console.error(`Drift detected: ${yamlPath} (${item.marker}) differs from ${item.filePath}`);
  }
  process.exit(1);
}

for (const item of drifted) {
  const indented = item.standalone
    .split("\n")
    .map((line) => (line.length > 0 ? `${item.indent}${line}` : ""))
    .join("\n");
  yaml = yaml.replace(item.match, () => `${item.header}${indented}${item.footer}`);
  console.log(`Synced ${item.filePath} -> ${yamlPath} (${item.marker})`);
}

fs.writeFileSync(yamlPath, eol === "\r\n" ? yaml.replace(/\n/g, "\r\n") : yaml, "utf8");
