#!/usr/bin/env node
// Lint set.yaml for the failure that broke `sbx create`:
//
//   capabilities[N]: capability com.docker.sandbox/lifecycle@1:
//     command must be a string or a list of strings
//
// A bare "${{ kit.args.<name> }}" list item does not stay a string after kit
// expansion: sbx parses the declared default as a typed YAML scalar, so
// host_browser_port (9222) becomes a number and js_wait_quiet (0.8) a float,
// and the expanded command list is rejected. Passing args as "name=value"
// keeps every item a string-shaped token.
//
// This check parses the args: block, finds every lifecycle `command:` list
// item that is exactly one bare kit.args reference to an arg whose default
// parses as a number or boolean, and fails. Run by the publish workflow's
// validate job and runnable standalone (Node >= 18, no dependencies):
//
//   node scripts/check-set-yaml.mjs [set.yaml]

import fs from "node:fs";

const yamlPath = process.argv[2] ?? "set.yaml";
const text = fs.readFileSync(yamlPath, "utf8").replace(/\r\n/g, "\n");
const lines = text.split("\n");

function defaultIsTypedScalar(raw) {
  const value = raw.replace(/^"|"$/g, "").replace(/^'|'$/g, "").trim();
  if (/^-?\d+$/.test(value)) return true; // int: 9222
  if (/^-?\d+\.\d+([eE][+-]?\d+)?$/.test(value)) return true; // float: 0.8
  if (/^(true|false)$/i.test(value)) return true;
  return false;
}

const typedArgs = new Set();
{
  // args: block starts at column 0; entries are indented by 2, defaults by 4.
  let inArgs = false;
  let current = null;
  for (const line of lines) {
    if (/^args:\s*$/.test(line)) { inArgs = true; continue; }
    if (inArgs && /^\S/.test(line) && !/^args:/.test(line)) break;
    if (!inArgs) continue;
    const argMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (argMatch) { current = argMatch[1]; continue; }
    const defMatch = line.match(/^ {4}default:\s*(.+?)\s*$/);
    if (defMatch && current && defaultIsTypedScalar(defMatch[1])) {
      typedArgs.add(current);
    }
  }
}

const bareArgItem = /^\s*-\s*"\$\{\{\s*kit\.args\.([A-Za-z0-9_-]+)\s*\}\}"\s*$/;
const failures = [];

// `command:` at any indent opens a block scalar list; items belong to it
// while lines are blank or indented deeper than the command key. Embedded
// heredocs live inside `command: ["sh", "-c", ...]` flow lists or block
// scalars and never produce a bare `- "${{ kit.args... }}"` line at the
// item indentation in practice.
let commandIndent = null;
for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  const cmdMatch = line.match(/^(\s*)command:\s*$/);
  if (cmdMatch) { commandIndent = cmdMatch[1].length; continue; }
  if (commandIndent === null) continue;
  if (line.trim() === "") continue;
  const indent = line.match(/^\s*/)[0].length;
  if (indent <= commandIndent) { commandIndent = null; continue; }
  const item = line.match(bareArgItem);
  if (item && typedArgs.has(item[1])) {
    failures.push(
      `${yamlPath}:${i + 1}: bare kit.args.${item[1]} in a command list expands to a non-string; ` +
      `pass it as "name=value" (e.g. "${item[1]}=\${{ kit.args.${item[1]} }})`
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(failure);
  console.error(`\n${failures.length} bare typed kit arg(s) in command lists in ${yamlPath}`);
  process.exit(1);
}
console.log(`OK: no bare typed kit args in command lists in ${yamlPath} (${typedArgs.size} typed args checked).`);
