import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createCacheServer } from "../server/app.js";
import { CacheStore } from "../server/store.js";
import { payloadHash, validateCandidate } from "../server/validation.js";
import { SharedClient } from "../extension/lib/providers.js";
import { AnalysisService } from "../extension/lib/service.js";
import { cacheKey, validateLabels } from "../extension/lib/core.js";
import { MODEL, PROMPT_VERSION } from "../extension/lib/constants.js";
import { context, database, defaults, json, labels } from "./extension/fixtures.js";

async function record(model = "hy4flash-free") {
  const ctx = await context();
  const value = labels(ctx);
  return {
    key: cacheKey(ctx, model),
    video: ctx.video,
    transcript_sha256: ctx.transcript_sha256,
    model,
    promptVersion: PROMPT_VERSION,
    labels: value,
    ...validateLabels(ctx, value),
  };
}

async function server(t) {
  const store = new CacheStore(":memory:");
  const app = createCacheServer({ store });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
    store.close();
  });
  return { store, origin: `http://127.0.0.1:${app.address().port}` };
}

function published(ctx, model) {
  return {
    schema_version: 1,
    status: "published",
    model,
    prompt_version: PROMPT_VERSION,
    labels: labels(ctx),
  };
}

// These are synthetic providers and records; no paid API or production cache is used.
test("shared candidates retain the producer model and keep model identities distinct", async () => {
  const client = new SharedClient();
  const custom = await client.candidate(await record());
  const native = await client.candidate(await record(MODEL));
  assert.equal(custom.payload.model, "hy4flash-free");
  assert.equal(native.payload.model, MODEL);
  assert.notEqual(custom.id, native.id);
  assert.equal((await client.candidate(await record())).id, custom.id);
});

test("server accepts bounded model names while rejecting malformed names and unknown prompts", async (t) => {
  const { store, origin } = await server(t);
  const client = new SharedClient();
  const ctx = await context();
  for (const [index, model] of ["hy4flash-free", "provider/model-v2:free", MODEL].entries()) {
    const item = await client.candidate(await record(model));
    // Set explicitly so this server test does not accidentally exercise only MODEL on old clients.
    item.payload.model = model;
    const hash = payloadHash(item.payload);
    const key = validateCandidate(item.payload, hash);
    store.save(key, hash, item.payload, `synthetic-${index}`, Date.now());
    const query = new URLSearchParams({
      bvid: ctx.video.bvid,
      page: ctx.video.page,
      cid: ctx.video.cid,
      transcript_sha256: ctx.transcript_sha256,
      model,
      prompt_version: PROMPT_VERSION,
    });
    const response = await fetch(`${origin}/v1/segments?${query}`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, model);
  }
  const base = (await client.candidate(await record())).payload;
  for (const model of ["", "x".repeat(201), "bad model", "bad\nmodel", "bad\u0000model"]) {
    const invalid = { ...base, model };
    assert.throws(() => validateCandidate(invalid, payloadHash(invalid)), {
      code: "INVALID_INPUT",
    });
  }
  const invalid = { ...base, prompt_version: "unknown-prompt" };
  assert.throws(() => validateCandidate(invalid, payloadHash(invalid)), { code: "INVALID_INPUT" });
});

test("shared lookup prefers the requested model and falls back only on a miss", async () => {
  const ctx = await context();
  const settings = { ...defaults, sharedRead: true, apiModel: "hy4flash-free" };
  const asked = [];
  let missing = false;
  let failure = false;
  const client = new SharedClient(
    async (url) => {
      const model = new URL(url).searchParams.get("model");
      asked.push(model);
      if (failure) {
        return json({}, { status: 429 });
      }
      if (missing && model === settings.apiModel) {
        return new Response(null, { status: 404 });
      }
      return json(published(ctx, model));
    },
    async () => true,
  );
  assert.equal((await client.lookupOutline(ctx, settings)).model, settings.apiModel);
  assert.deepEqual(asked, [settings.apiModel]);
  asked.length = 0;
  missing = true;
  assert.equal((await client.lookupOutline(ctx, settings)).model, MODEL);
  assert.deepEqual(asked, [settings.apiModel, MODEL]);
  asked.length = 0;
  failure = true;
  await assert.rejects(client.lookupOutline(ctx, settings), { code: "SHARED_HTTP" });
  assert.deepEqual(asked, [settings.apiModel]);
});

test("shared fallback keeps producer identity when saved and read from the local alias", async (t) => {
  const ctx = await context();
  const db = database();
  t.after(async () => (await db.open()).close());
  const settings = { ...defaults, sharedRead: true, apiModel: "hy4flash-free" };
  const shared = new SharedClient(
    async (url) => {
      const model = new URL(url).searchParams.get("model");
      return model === MODEL ? json(published(ctx, MODEL)) : new Response(null, { status: 404 });
    },
    async () => true,
  );
  const service = new AnalysisService({ db, shared, settings: async () => settings });
  const hit = await service.findRecord(ctx);
  assert.equal(hit.record.model, MODEL, "a reader's model setting must not rename the producer");
  assert.equal(hit.record.key, cacheKey(ctx, settings.apiModel));
  const local = await service.findRecord(ctx, false);
  assert.equal(local.record.model, MODEL);
  assert.equal(local.record.source, "local-cache");
});
