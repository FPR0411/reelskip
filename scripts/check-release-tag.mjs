import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export function checkReleaseTag(tag, root = fileURLToPath(new URL("../", import.meta.url))) {
  assert.match(
    tag || "",
    /^v\d+\.\d+\.\d+(?:\.\d+)?$/,
    "Release tag must match the numeric extension version",
  );
  const readJson = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
  const manifest = readJson("extension/manifest.json");
  const pkg = readJson("package.json");
  const version = tag.slice(1);
  assert.equal(manifest.version, version, "Manifest version must match the release tag");
  assert.equal(pkg.version, version, "Package version must match the release tag");
  const notes = `docs/releases/${version}.md`;
  assert.ok(existsSync(path.join(root, notes)), "Release notes must exist before publication");
  assert.ok(readFileSync(path.join(root, notes), "utf8").trim(), "Release notes must not be empty");
  return { version, notes };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(checkReleaseTag(process.argv[2]).version);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
