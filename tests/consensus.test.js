import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CacheStore } from "../server/store.js";
import { createCacheServer } from "../server/app.js";
import { ConsensusStore } from "../server/consensus-store.js";
import { SharedClient } from "../extension/lib/providers.js";
import { validateLabels } from "../extension/lib/core.js";
import { MODEL, PROMPT_VERSION } from "../extension/lib/constants.js";
import { context, labels } from "./extension/fixtures.js";
import { payloadHash, validateCandidate } from "../server/validation.js";

async function fixture(t) {
  const store = new ConsensusStore(":memory:", { enabled: true });
  t.after(() => store.close());
  const ctx = await context();
  const value = labels(ctx);
  const { payload } = await new SharedClient().candidate({
    key: "consensus-fixture",
    video: ctx.video,
    transcript_sha256: ctx.transcript_sha256,
    model: MODEL,
    promptVersion: PROMPT_VERSION,
    labels: value,
    ...validateLabels(ctx, value),
  });
  const key = validateCandidate(payload, payloadHash(payload));
  return { store, payload, key, ctx };
}

function submit(store, key, payload, ip, time = 1000) {
  return store.save(key, payloadHash(payload), payload, ip, time);
}

test("consensus enforcement is disabled by default for early deployments", async (t) => {
  const { payload, key } = await fixture(t);
  const store = new ConsensusStore(":memory:");
  t.after(() => store.close());
  assert.equal(submit(store, key, payload, "198.51.100.1").receipt.status, "accepted");
  assert.deepEqual(store.lookup(key).labels, payload.labels);
});

test("a single public source stays pending and repeated addresses in one network are not extra votes", async (t) => {
  const { store, payload, key, ctx } = await fixture(t);
  const first = submit(store, key, payload, "198.51.100.1");
  assert.equal(first.receipt.status, "pending");
  assert.equal(store.lookup(key), null);
  assert.equal(store.lookupByVideo(ctx.video.bvid, ctx.video.page), null);
  assert.equal(store.publicStats(1000).cached_records, 0);
  submit(store, key, payload, "198.51.100.2", 2000);
  assert.equal(store.lookup(key), null);
  const second = submit(store, key, payload, "203.0.113.1", 3000);
  assert.equal(second.receipt.status, "accepted");
  assert.deepEqual(store.lookup(key).labels, payload.labels);
  assert.equal(store.publicStats(3000).cached_records, 1);
});

test("one source cannot vote twice for conflicting results and prose variations do not create new candidates", async (t) => {
  const { store, payload, key } = await fixture(t);
  const first = submit(store, key, payload, "198.51.100.1");
  const prose = structuredClone(payload);
  prose.labels.summary = "Same boundaries, different explanation.";
  const repeated = submit(store, key, prose, "198.51.100.2", 2000);
  assert.equal(repeated.receipt.submission_id, first.receipt.submission_id);
  assert.equal(store.lookup(key), null);
  const competing = structuredClone(payload);
  competing.labels.segments = [];
  competing.segments = [];
  submit(store, key, competing, "198.51.100.1", 3000);
  submit(store, key, payload, "203.0.113.1", 4000);
  assert.equal(store.lookup(key), null);
  submit(store, key, payload, "192.0.2.1", 5000);
  assert.deepEqual(store.lookup(key).labels, payload.labels);
});

test("anonymous corrections stay pending; only explicit local review replaces published data", async (t) => {
  const { store, payload, key } = await fixture(t);
  submit(store, key, payload, "198.51.100.1");
  submit(store, key, payload, "203.0.113.1", 2000);
  const correction = structuredClone(payload);
  correction.labels.segments = [];
  correction.segments = [];
  const pending = submit(store, key, correction, "192.0.2.1", 3000);
  submit(store, key, correction, "192.0.3.1", 4000);
  assert.equal(pending.receipt.status, "pending");
  assert.deepEqual(store.lookup(key).labels, payload.labels);
  assert.equal(store.reviewQueue().length, 1);
  assert.throws(() => store.approve(pending.receipt.submission_id, "", 5000));
  const approved = store.approve(
    pending.receipt.submission_id,
    "Verified against the original video",
    5000,
  );
  assert.equal(approved.status, "accepted");
  assert.deepEqual(store.lookup(key).labels, correction.labels);
  assert.equal(store.reviewQueue().length, 1);
  assert.equal(store.moderationHistory()[0].action, "approve");
  store.revoke(approved.submission_id);
  assert.throws(
    () => submit(store, key, correction, "192.0.4.1", 6000),
    (error) => error.status === 410,
  );
  assert.throws(
    () => store.approve(pending.receipt.submission_id, "Do not resurrect revoked cache", 7000),
    (error) => error.status === 410,
  );
});

test("pending variants are bounded and expire without touching published records", async (t) => {
  const { store, payload, key } = await fixture(t);
  for (let index = 0; index < 8; index += 1) {
    const variant = structuredClone(payload);
    variant.labels.segments[0].confidence = 0.9 + index / 1000;
    submit(store, key, variant, `198.51.${index}.1`, 1000 + index);
  }
  const excess = structuredClone(payload);
  excess.labels.segments[0].confidence = 0.95;
  assert.throws(
    () => submit(store, key, excess, "192.0.2.1", 2000),
    (error) => error.status === 429,
  );
  assert.equal(store.reviewQueue().length, 8);
  store.prune(8 * 86400000);
  assert.equal(store.reviewQueue().length, 0);
  assert.equal(store.lookup(key), null);
});

test("IPv6 spelling and privacy addresses cannot manufacture an extra network vote", async (t) => {
  const { store, payload, key } = await fixture(t);
  submit(store, key, payload, "2001:db8:1::1");
  submit(store, key, payload, "2001:db8:1:0:abcd:1234:0:2", 2000);
  assert.equal(store.lookup(key), null);
  submit(store, key, payload, "2001:db8:2::1", 3000);
  assert.ok(store.lookup(key));
});

test("daily admission cap bounds submissions even when every interval is respected", async (t) => {
  const { store } = await fixture(t);
  for (let index = 0; index < 200; index += 1) {
    assert.equal(store.consume("198.51.100.1", index * 1000).allowed, true);
  }
  const capped = store.consume("198.51.100.1", 200000);
  assert.equal(capped.allowed, false);
  assert.ok(capped.retryAfter > 600);
  assert.equal(store.consume("198.51.100.1", 86400000).allowed, true);
});

test("upgrading preserves published payloads byte-for-byte and restart does not duplicate voters", async (t) => {
  const { payload, key } = await fixture(t);
  const directory = mkdtempSync(path.join(tmpdir(), "reelskip-consensus-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(directory, "cache.sqlite");
  let store = new CacheStore(file);
  store.save(key, payloadHash(payload), payload, "198.51.100.1", 1000);
  const before = { ...store.db.prepare("SELECT * FROM records WHERE cache_key = ?").get(key) };
  store.close();
  store = new ConsensusStore(file, { enabled: true });
  assert.deepEqual(
    { ...store.db.prepare("SELECT * FROM records WHERE cache_key = ?").get(key) },
    before,
  );
  const other = structuredClone(payload);
  other.model = "different-model";
  const otherKey = validateCandidate(other, payloadHash(other));
  submit(store, otherKey, other, "198.51.100.1", 2000);
  store.close();
  store = new ConsensusStore(file, { enabled: true });
  try {
    submit(store, otherKey, other, "198.51.100.2", 3000);
    assert.equal(store.lookup(otherKey), null);
    submit(store, otherKey, other, "203.0.113.1", 4000);
    assert.ok(store.lookup(otherKey));
  } finally {
    store.close();
  }
});

test("reports keep a fresh AI correction pending even when consensus is disabled", async (t) => {
  const { payload, key } = await fixture(t);
  const store = new ConsensusStore(":memory:");
  t.after(() => store.close());
  const original = submit(store, key, payload, "198.51.100.1");
  const candidate = structuredClone(payload);
  candidate.model = "another-model";
  candidate.labels.segments = [];
  candidate.segments = [];
  let time = 2000;
  const server = createCacheServer({ store, now: () => time });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const body = {
    original: {
      ...payload.video,
      transcript_sha256: payload.transcript_sha256,
      model: payload.model,
      prompt_version: payload.prompt_version,
    },
    candidate,
  };
  delete body.original.duration;
  delete body.original.title;
  delete body.original.part;
  const post = () =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": payloadHash(body) },
      body: JSON.stringify(body),
    });
  const response = await post();
  assert.equal(response.status, 201);
  const receipt = await response.json();
  assert.equal(receipt.status, "pending");
  assert.deepEqual(store.lookup(key).labels, payload.labels);
  assert.equal(store.lookup(validateCandidate(candidate, payloadHash(candidate))), null);
  const reports = store.reportQueue();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].original_id, original.receipt.submission_id);
  time += 1000;
  assert.equal((await post()).status, 200);
  assert.equal(store.reportQueue().length, 1);
  store.approve(receipt.submission_id, "已核对真实视频，确认旧标记误报", time);
  assert.equal(store.lookup(key), null);
  assert.deepEqual(
    store.lookupByVideo(payload.video.bvid, payload.video.page).segments,
    candidate.segments,
  );
  assert.equal(store.lookupByVideo(payload.video.bvid, payload.video.page).model, candidate.model);
});

test("HTTP never exposes a pending candidate and publishes only after another network agrees", async (t) => {
  const { store, payload, ctx } = await fixture(t);
  let now = 1000;
  const server = createCacheServer({ store, trustedProxies: ["127.0.0.1"], now: () => now });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (ip) =>
    fetch(`${origin}/v1/candidates`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": payloadHash(payload),
        "X-Real-IP": ip,
      },
      body: JSON.stringify(payload),
    });
  const first = await post("198.51.100.1");
  assert.equal((await first.json()).status, "pending");
  const lookup = `${origin}/v1/segments-by-video?bvid=${ctx.video.bvid}&page=${ctx.video.page}`;
  assert.equal((await fetch(lookup)).status, 404);
  now = 2000;
  assert.equal((await (await post("203.0.113.1")).json()).status, "accepted");
  assert.equal((await fetch(lookup)).status, 200);
});
