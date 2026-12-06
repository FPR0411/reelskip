import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkReleaseTag } from "../scripts/check-release-tag.mjs";

function fixture(t, { packageVersion = "0.1.6", manifestVersion = "0.1.6", notes = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "reelskip-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "extension"));
  mkdirSync(path.join(root, "docs/releases"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: packageVersion }));
  writeFileSync(
    path.join(root, "extension/manifest.json"),
    JSON.stringify({ version: manifestVersion }),
  );
  if (notes) {
    writeFileSync(path.join(root, "docs/releases/0.1.6.md"), "Release notes\n");
  }
  return root;
}

test("release guard returns the matching version and in-repository notes", (t) => {
  assert.deepEqual(checkReleaseTag("v0.1.6", fixture(t)), {
    version: "0.1.6",
    notes: "docs/releases/0.1.6.md",
  });
});

test("release guard rejects mismatched tags, metadata and absent notes before publication", (t) => {
  const root = fixture(t);
  for (const tag of ["v0.1.5", "0.1.6", "v0.1.6/../../secret", "v0.1.6-beta"]) {
    assert.throws(() => checkReleaseTag(tag, root), /tag|version/i);
  }
  assert.throws(
    () => checkReleaseTag("v0.1.6", fixture(t, { packageVersion: "0.1.5" })),
    /version/i,
  );
  assert.throws(() => checkReleaseTag("v0.1.6", fixture(t, { notes: false })), /notes/i);
});
