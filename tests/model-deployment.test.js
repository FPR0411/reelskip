import { test } from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { ASR_MODEL, ASR_MODEL_SOURCES, modelSource } from "../extension/lib/asr-config.js";

test("the speech model is pinned to a public snapshot and the project hosts no copy", async () => {
  assert.equal(new URL(ASR_MODEL.url).origin, "https://huggingface.co");
  assert.match(
    ASR_MODEL.url,
    /\/resolve\/2365baeacb507f821a0c8120fcee3d484dba7a07\/model\.int8\.onnx$/,
  );
  assert.equal(ASR_MODEL.bytes, 239233841);
  assert.equal(
    ASR_MODEL.sha256,
    "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
  );
  assert.deepEqual(
    ASR_MODEL_SOURCES.map((source) => source.id),
    ["hf-mirror", "huggingface"],
  );
  // Every source serves the same file; only the host differs.
  const path = new URL(ASR_MODEL.url).pathname;
  for (const source of ASR_MODEL_SOURCES) {
    assert.equal(new URL(source.url).pathname, path, source.id);
  }
  // The retired self-hosted source id still resolves, so an upgraded browser keeps working.
  assert.equal(modelSource("skipad").id, "hf-mirror");
  assert.equal(modelSource("unreviewed"), undefined);
});

test("the retired self-hosted model deployment is gone", async () => {
  for (const file of [
    "../server/deploy/model.sh",
    "../server/deploy-model.ps1",
    "../server/MODEL-NOTICE.md",
  ]) {
    await assert.rejects(access(new URL(file, import.meta.url)), { code: "ENOENT" }, file);
  }
  const nginx = await readFile(new URL("../server/deploy/nginx.conf", import.meta.url), "utf8");
  assert.equal(nginx.includes("/models/"), false);
  assert.match(nginx, /location \/v1\//);
  assert.match(nginx, /location = \/healthz/);
  const manifest = JSON.parse(
    await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"),
  );
  assert.equal(
    manifest.host_permissions.some((host) => /huggingface|hf\.co/.test(host)),
    false,
  );
});

test("both deployment packages include the badge module required by the cache API", async () => {
  for (const file of ["deploy.ps1", "deploy-api.ps1", "deploy/api.sh"]) {
    const text = await readFile(new URL(`../server/${file}`, import.meta.url), "utf8");
    assert.ok(text.includes("server/badges.js"), file);
  }
});

test("all server deployment packages include the consensus store module", async () => {
  for (const file of ["deploy.ps1", "deploy-api.ps1", "deploy/api.sh"]) {
    const text = await readFile(new URL(`../server/${file}`, import.meta.url), "utf8");
    assert.ok(text.includes("server/consensus-store.js"), file);
  }
});
