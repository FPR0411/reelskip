#!/usr/bin/env node
// Point the whole project at a different shared-cache host in one step.
//
// The default host appears in several places that must stay in sync: the extension
// constant, the ASR model URL, the manifest host permission and the matching entry in
// the packaging checks. Editing them by hand is how a build ends up shipping a host
// permission that no longer matches the constant, so this script rewrites every
// tracked reference at once.
//
//   node scripts/set-shared-host.mjs https://cache.example.com          # rewrite
//   node scripts/set-shared-host.mjs https://cache.example.com --dry-run # list only
//
// Only files tracked by git are considered, so build output and local scratch files
// are never touched.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The current host is read from the extension constant so the script keeps working
// after it has already been pointed somewhere else.
const constantsFile = path.join(root, "extension", "lib", "constants.js");
const current = /DEFAULT_SHARED_URL = "(https:\/\/[^"]+)"/.exec(
  readFileSync(constantsFile, "utf8"),
)?.[1];

function usage(message) {
  if (message) {
    console.error(message);
  }
  console.error("Usage: node scripts/set-shared-host.mjs <https://host> [--dry-run]");
  process.exit(2);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const target = args.find((value) => !value.startsWith("--"));
if (!current) {
  usage("Could not read DEFAULT_SHARED_URL from extension/lib/constants.js.");
}
if (!target) {
  usage();
}

let parsed;
try {
  parsed = new URL(target);
} catch {
  usage(`Not a valid URL: ${target}`);
}
if (parsed.protocol !== "https:" || parsed.search || parsed.hash || parsed.pathname !== "/") {
  usage("Use an https origin with no path, query or hash, e.g. https://cache.example.com.");
}
const next = parsed.origin;
if (next === current) {
  console.log(`Shared host is already ${next}; nothing to do.`);
  process.exit(0);
}

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
const skipped = new Set([
  "package-lock.json",
  "extension/asr/vendor/sherpa-onnx-asr.js",
  "extension/asr/vendor/runtime.wasm",
  "extension/asr/vendor/support.bin",
]);

const changed = [];
for (const relative of tracked) {
  if (skipped.has(relative) || !/\.(js|mjs|json|html|md|sh|conf|ps1|css|txt)$/.test(relative)) {
    continue;
  }
  const file = path.join(root, relative);
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (!source.includes(current)) {
    continue;
  }
  const hits = source.split(current).length - 1;
  changed.push({ relative, hits });
  if (!dryRun) {
    writeFileSync(file, source.split(current).join(next), "utf8");
  }
}

if (changed.length === 0) {
  console.log(`No tracked file references ${current}.`);
  process.exit(0);
}
const total = changed.reduce((sum, item) => sum + item.hits, 0);
for (const { relative, hits } of changed) {
  console.log(`${dryRun ? "would change" : "changed"} ${relative} (${hits})`);
}
console.log(
  `\n${dryRun ? "Would rewrite" : "Rewrote"} ${total} reference(s) in ${changed.length} file(s): ${current} -> ${next}`,
);
if (!dryRun) {
  console.log("Next: npm run verify && npm run pack");
}
