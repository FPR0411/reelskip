import { test } from "node:test";
import assert from "node:assert/strict";
import { AnalysisService } from "../../extension/lib/service.js";
import { SharedClient } from "../../extension/lib/providers.js";
import { AppError, cacheKey } from "../../extension/lib/core.js";
import { MODEL, OUTLINE_PROMPT_VERSION, PROMPT_VERSION } from "../../extension/lib/constants.js";
import { context, labels, ref, defaults, database, deferred, json } from "./fixtures.js";

async function fixture(overrides = {}) {
  const ctx = await context();
  const db = database();
  const count = { model: 0, bili: 0, shared: 0 };
  const service = new AnalysisService({
    db,
    bili: {
      load: async () => {
        count.bili++;
        return ctx;
      },
    },
    model: {
      analyze: async () => {
        count.model++;
        return { labels: labels(ctx), usage: { promptTokens: 1000 }, elapsedMs: 123 };
      },
    },
    shared: {
      lookup: async () => {
        count.shared++;
        return null;
      },
    },
    settings: async () => ({ ...defaults }),
    ...overrides,
  });
  return { ctx, db, service, count };
}

async function uploadFixture(overrides = {}) {
  const settings = { ...defaults, sharedUpload: true, autoUpload: true };
  const requests = [];
  const shared = new SharedClient(
    async (url, init) => {
      requests.push({ url, init });
      return json({ schema_version: 1, status: "accepted", submission_id: "test-receipt" });
    },
    async () => true,
  );
  const f = await fixture({ shared, settings: async () => settings, ...overrides });
  return { ...f, settings, requests, shared };
}

test("a prompt upgrade preserves prior records while creating and reusing the new cache", async (t) => {
  const f = await fixture();
  t.after(async () => (await f.db.open()).close());
  const previous = f.service.makeRecord(f.ctx, labels(f.ctx));
  previous.promptVersion = "ad-cues-v3-pipe";
  previous.key = previous.key.replace(PROMPT_VERSION, previous.promptVersion);
  await f.db.put("records", previous);
  assert.equal((await f.service.prepare(ref)).record, null);
  assert.equal(f.count.model, 0);
  const current = await f.service.analyze(ref);
  assert.equal(current.record.promptVersion, "ad-cues-v7-json");
  assert.equal(current.record.key, cacheKey(f.ctx));
  assert.equal(f.count.model, 1);
  // Compact storage drops duplicated evidence cue bodies (evidence_ids are kept),
  // so the round-tripped prior record keeps its identity without that redundancy.
  const preserved = await f.db.get("records", previous.key);
  assert.equal(preserved.key, previous.key);
  assert.equal(preserved.createdAt, previous.createdAt);
  assert.equal(preserved.model, previous.model);
  assert.equal(preserved.promptVersion, previous.promptVersion);
  assert.equal(preserved.segments[0].brand, previous.segments[0].brand);
  assert.deepEqual(preserved.segments[0].evidence, []);
  assert.equal((await f.db.all("records")).length, 2);
  assert.equal((await f.service.prepare(ref)).record.source, "local-cache");
  await f.service.analyze(ref);
  assert.equal(f.count.model, 1);
});

test("shared cache echoes never become independent submissions", async (t) => {
  const f = await uploadFixture();
  t.after(async () => (await f.db.open()).close());
  const record = { ...f.service.makeRecord(f.ctx, labels(f.ctx)), source: "shared" };
  await f.db.put("records", record);
  const result = await f.service.syncPending();
  assert.equal(result.sent, 0);
  assert.equal(result.skipped, 1);
  assert.equal(f.requests.length, 0);
  await assert.rejects(f.service.upload(record.key), (error) => error.code === "SHARED_ECHO");
  assert.equal(f.requests.length, 0);
});

test("reporting shared errors reruns AI and persists a report-specific retry", async (t) => {
  let fail = true;
  const shared = new SharedClient(
    async (url) => {
      assert.equal(new URL(url).pathname, "/v1/reports");
      return fail
        ? json({}, 503)
        : json({ schema_version: 1, status: "pending", submission_id: "report-id" });
    },
    async () => true,
  );
  const f = await uploadFixture({ shared });
  t.after(async () => (await f.db.open()).close());
  f.settings.autoUpload = false;
  const original = { ...f.service.makeRecord(f.ctx, labels(f.ctx)), source: "shared" };
  await f.db.put("records", original);
  const reportOriginal = {
    bvid: original.video.bvid,
    page: original.video.page,
    cid: original.video.cid,
    transcript_sha256: original.transcript_sha256,
    model: original.model,
    prompt_version: original.promptVersion,
  };
  const result = await f.service.analyze(ref, { force: true, reportOriginal });
  assert.equal(f.count.model, 1);
  assert.match(result.warning, /已保存在本地/);
  const stored = await f.db.get("records", result.record.key);
  assert.equal(stored.reportOriginal.model, original.model);
  fail = false;
  assert.equal((await f.service.upload(stored.key)).status, "pending");
  const body = (await f.db.all("outbox"))[0].payload;
  assert.equal(body.original.bvid, ref.bvid);
  assert.equal(body.candidate.model, stored.model);
});

test("new analysis automatically uploads once after local save and reuses its receipt", async () => {
  const f = await uploadFixture();
  f.service.notify = (_route, { job }) => {
    if (job?.stage === "upload") {
      assert.equal(job.status, "running");
    }
  };
  const originalUpload = f.shared.upload.bind(f.shared);
  f.shared.upload = async (candidate, settings) => {
    assert.ok(await f.db.get("records", candidate.recordKey), "local result is already persisted");
    return originalUpload(candidate, settings);
  };
  const result = await f.service.analyze(ref);
  assert.equal(result.job.status, "done");
  assert.equal(result.record.source, "deepseek");
  assert.match(result.notice, /已自动上传/);
  assert.equal(result.warning, "");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].init.method, "POST");
  assert.equal(f.requests[0].init.credentials, "omit");
  assert.equal(new URL(f.requests[0].url).pathname, "/v1/candidates");
  assert.equal(f.requests[0].init.body.includes(defaults.apiKey), false);
  const row = (await f.db.all("outbox"))[0];
  assert.equal(row.status, "sent");
  assert.equal(row.receipt.submission_id, "test-receipt");
  await f.service.prepare(ref);
  await f.service.analyze(ref);
  await f.service.upload(result.record.key);
  assert.equal(f.requests.length, 1, "cache hits and confirmed manual resubmits reuse state");
  assert.equal(f.count.model, 1);
});

test("automatic-upload opt-out keeps manual upload and the master opt-out gates both", async () => {
  const f = await uploadFixture();
  f.settings.autoUpload = false;
  const result = await f.service.analyze(ref);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.db.all("outbox")).length, 0);
  assert.equal(result.warning, "");
  await f.service.upload(result.record.key);
  assert.equal(f.requests.length, 1);

  const disabled = await uploadFixture();
  disabled.settings.sharedUpload = false;
  const local = await disabled.service.analyze(ref);
  assert.equal(disabled.requests.length, 0);
  await assert.rejects(disabled.service.upload(local.record.key), { code: "SHARED_DISABLED" });
});

test("cache-only analysis and page preparation keep automatic upload dormant", async () => {
  const f = await uploadFixture();
  f.settings.sharedRead = true;
  f.shared.lookupOutline = async () => ({ model: MODEL, labels: labels(f.ctx) });
  assert.equal((await f.service.analyze(ref)).record.source, "shared");
  assert.equal((await f.service.prepare(ref)).record.source, "local-cache");
  assert.equal(f.requests.length, 0);
  assert.equal(f.count.model, 0);
  assert.equal((await f.db.all("outbox")).length, 0);
});

test("automatic upload includes a successfully validated zero-ad result", async () => {
  const f = await uploadFixture();
  f.service.model.analyze = async () => ({ labels: { ...labels(f.ctx), segments: [] } });
  const result = await f.service.analyze(ref);
  assert.equal(result.record.segments.length, 0);
  assert.deepEqual(JSON.parse(f.requests[0].init.body).segments, []);
});

test("automatic-upload failures keep analysis successful with one attempt and a manual retry", async (t) => {
  for (const status of [429, 503]) {
    await t.test(`HTTP ${status}`, async () => {
      const f = await uploadFixture();
      let attempts = 0;
      const sentKeys = [];
      f.shared.fetcher = async (_url, init) => {
        sentKeys.push(init.headers["Idempotency-Key"]);
        attempts++;
        return attempts === 1
          ? json({ error: "synthetic" }, { status })
          : json({ schema_version: 1, status: "accepted", submission_id: "retry-receipt" });
      };
      const result = await f.service.analyze(ref);
      assert.equal(result.job.status, "done");
      assert.equal(result.record.segments.length, 1);
      assert.match(result.warning, /已保存在本地.*自动上传暂未完成/);
      assert.equal(attempts, 1);
      assert.equal((await f.db.all("outbox"))[0].status, "error");
      assert.equal((await f.service.prepare(ref)).record.source, "local-cache");
      await f.service.upload(result.record.key);
      assert.equal(attempts, 2);
      assert.equal(sentKeys[0], sentKeys[1]);
      assert.equal((await f.db.all("outbox"))[0].status, "sent");
      assert.equal(f.count.model, 1);
      assert.equal(
        (await f.db.all("events")).some((row) => row.type === "analysis-error"),
        false,
      );
    });
  }
});

test("a duplicate submission is recorded as delivered instead of retried forever", async () => {
  const f = await uploadFixture();
  let attempts = 0;
  f.shared.fetcher = async () => {
    attempts++;
    return json({ error: { code: "CACHE_EXISTS", message: "synthetic" } }, { status: 409 });
  };
  const result = await f.service.analyze(ref);
  assert.equal(result.job.status, "done");
  assert.equal(result.record.segments.length, 1);
  // A conflict means the shared cache already holds this video and subtitle
  // version, so the analysis itself succeeded and no warning should be raised.
  assert.equal(result.warning, "");
  assert.equal(attempts, 1);
  const [entry] = await f.db.all("outbox");
  assert.equal(entry.status, "sent");
  assert.deepEqual(entry.receipt, { schema_version: 1, status: "accepted", duplicate: true });
  // The startup sweep must skip it, otherwise every wake would re-submit.
  await f.service.syncPending({ automatic: true });
  assert.equal(attempts, 1);
  assert.equal(
    (await f.db.all("events")).some((row) => row.type === "sync-error"),
    false,
  );
});

test("a revoked record is terminal and never resubmitted", async () => {
  const f = await uploadFixture();
  let attempts = 0;
  f.shared.fetcher = async () => {
    attempts++;
    return json({ error: { code: "REVOKED", message: "synthetic" } }, { status: 410 });
  };
  const result = await f.service.analyze(ref);
  assert.equal(result.job.status, "done");
  assert.equal(result.warning, "");
  const [entry] = await f.db.all("outbox");
  assert.equal(entry.status, "sent");
  assert.deepEqual(entry.receipt, { schema_version: 1, status: "revoked", duplicate: false });
  await f.service.syncPending({ automatic: true });
  assert.equal(attempts, 1);
});

test("missing host permission preserves the local analysis and a safe upload warning", async () => {
  const f = await uploadFixture();
  f.shared.hasPermission = async () => false;
  const result = await f.service.analyze(ref);
  assert.equal(result.job.status, "done");
  assert.match(result.warning, /共享域名授权/);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.db.all("outbox"))[0].error.code, "SHARED_PERMISSION");
});

test("failed or invalid model output leaves automatic upload dormant", async () => {
  for (const invalid of [false, true]) {
    const f = await uploadFixture();
    f.service.model.analyze = async () => {
      if (invalid) {
        return { labels: { ...labels(f.ctx), transcript_sha256: "a".repeat(64) } };
      }
      throw new AppError("OUTPUT", "合成模型错误");
    };
    await assert.rejects(f.service.analyze(ref));
    assert.equal(f.requests.length, 0);
    assert.equal((await f.db.all("outbox")).length, 0);
  }
});

test("settings changed during analysis are rechecked before automatic upload", async () => {
  for (const key of ["autoUpload", "sharedUpload"]) {
    const f = await uploadFixture();
    const gate = deferred();
    const started = deferred();
    f.service.model.analyze = async () => {
      started.resolve();
      await gate.promise;
      return { labels: labels(f.ctx) };
    };
    const task = f.service.analyze(ref);
    assert.equal(f.service.analyze(ref), task);
    await started.promise;
    f.settings[key] = false;
    gate.resolve();
    assert.equal((await task).job.status, "done");
    assert.equal(f.requests.length, 0);
  }
  const f = await uploadFixture();
  f.service.notify = (_route, { job }) => {
    if (job?.stage === "upload") {
      f.settings.autoUpload = false;
    }
  };
  const result = await f.service.analyze(ref);
  assert.equal(result.job.status, "done");
  assert.equal(f.requests.length, 0);
  assert.equal(result.warning, "");
  assert.equal(result.notice.includes("已自动上传"), false);
});

test("explicit online refresh queries the server even with a local record and keeps identical undo identity", async () => {
  const ctx = await context();
  const settings = { ...defaults, sharedRead: true };
  let remote = null;
  let requests = 0;
  const f = await fixture({
    settings: async () => settings,
    shared: {
      lookup: async () => {
        requests++;
        return remote;
      },
    },
  });
  const first = await f.service.analyze(ref);
  remote = labels(ctx);
  const before = requests;
  assert.equal((await f.service.prepare(ref)).record.source, "local-cache");
  assert.equal(requests, before);
  const online = await f.service.prepare(ref, { preferShared: true });
  assert.equal(online.record.source, "shared");
  assert.equal(online.record.createdAt, first.record.createdAt);
  assert.equal(requests, before + 1);
  assert.equal(f.count.model, 1);
  assert.equal((await f.db.all("events")).filter((row) => row.type === "shared-hit").length, 1);
  settings.sharedRead = false;
  assert.equal((await f.service.prepare(ref, { preferShared: true })).record.source, "local-cache");
  assert.equal(requests, before + 1);
});

test("online refresh keeps a valid local result on miss or service failure", async () => {
  const f = await fixture({ settings: async () => ({ ...defaults, sharedRead: true }) });
  const first = await f.service.analyze(ref);
  const miss = await f.service.prepare(ref, { preferShared: true });
  assert.equal(miss.record.createdAt, first.record.createdAt);
  assert.match(miss.warning, /线上暂无/);
  f.service.shared.lookup = async () => {
    throw new AppError("SHARED_NETWORK", "服务暂时不可用");
  };
  const failed = await f.service.prepare(ref, { preferShared: true });
  assert.equal(failed.record.source, "local-cache");
  assert.equal(failed.record.createdAt, first.record.createdAt);
  assert.match(failed.warning, /服务暂时不可用/);
  assert.equal(f.count.model, 1);
});
test("IndexedDB CRUD, interrupted job recovery and bounded event history", async () => {
  const db = database();
  await db.put("jobs", { route: "route", status: "running", usage: { promptTokens: 99 } });
  await db.recoverJobs();
  const job = await db.get("jobs", "route");
  assert.equal(job.status, "error");
  assert.equal(job.stage, "interrupted");
  assert.equal(job.usage.promptTokens, 99);
  for (let i = 0; i < 205; i++) {
    await db.log({ type: i % 2 ? "cache-hit" : "api-call" });
  }
  assert.equal((await db.all("events")).length, 200);
  await db.put("records", { key: "k" });
  assert.equal((await db.stats()).records, 1);
  await db.remove("records", "k");
  assert.equal((await db.stats()).records, 0);
  await db.put("outbox", { id: "x", status: "pending" });
  assert.equal((await db.stats()).pendingUploads, 1);
  await db.clearRecords();
  assert.equal((await db.stats()).pendingUploads, 0);
  assert.equal((await db.all("events")).length, 200);
});
test("compactStoredRecords rewrites legacy v1 rows once and leaves v2 rows untouched", async () => {
  const db = database();
  const ctx = await context();
  const legacy = {
    key: "legacy-key",
    version: 1,
    video: { ...ctx.video },
    video_key: ctx.video_key,
    transcript_sha256: ctx.transcript_sha256,
    cueCount: 4,
    labels: {
      video_key: ctx.video_key,
      transcript_sha256: ctx.transcript_sha256,
      summary: "S",
      segments: [],
    },
    summary: "S",
    segments: [
      {
        start_id: 2,
        end_id: 3,
        start: 10,
        end: 20,
        brand: "B",
        confidence: 0.98,
        reason: "R",
        evidence_ids: [2, 3],
        evidence: [{ id: 2, from: 10, to: 15, content: "x" }],
      },
    ],
    topic: "话题",
    model: "deepseek-flash",
    promptVersion: "ad-cues-v7-json",
    createdAt: 111,
    source: "deepseek",
    usage: { promptTokens: 100 },
    elapsedMs: 5,
  };
  // Seed through the raw store so the row stays in the legacy v1 shape; put() would
  // compact it on write and leave nothing to migrate.
  await db.execute("records", "readwrite", (object) => object.put(legacy));
  // A row without a usable video identity must be left alone, not rewritten with a
  // "undefined:pundefined" handle.
  await db.execute("records", "readwrite", (object) => object.put({ key: "no-video" }));
  const first = await db.compactStoredRecords();
  assert.deepEqual(first, { migrated: 1, skipped: 1 });
  const raw = await db.execute("records", "readonly", (object) => object.getAll());
  const migrated = raw.find((row) => row.key === "legacy-key");
  assert.equal(migrated.v, 2);
  assert.equal(migrated.bp, `${ctx.video.bvid}:p${ctx.video.page}`);
  assert.equal(migrated.labels, undefined);
  assert.equal(migrated.segments[0].evidence, undefined);
  assert.deepEqual(migrated.segments[0].evidence_ids, [2, 3]);
  // The migrated row still expands back into the full in-memory shape.
  const expanded = await db.get("records", "legacy-key");
  assert.equal(expanded.version, 1);
  assert.equal(expanded.video_key, ctx.video_key);
  assert.equal(expanded.labels.summary, "S");
  assert.deepEqual(expanded.segments[0].evidence, []);
  // Second run is a no-op: nothing left to migrate, the dirty row still skipped.
  assert.deepEqual(await db.compactStoredRecords(), { migrated: 0, skipped: 2 });
  assert.equal((await db.get("records", "no-video")).key, "no-video");
});
test("pruneOutbox drops failed rows from replaced hosts and keeps deliverable ones", async () => {
  const db = database();
  const origin = "https://cache.example.com";
  // A failed receipt for a retired host can never be delivered; the current host keeps
  // its failures so they still retry, and delivered rows stay as the idempotency record.
  await db.put("outbox", { id: "old:1", origin: "https://retired.example.com", status: "error" });
  await db.put("outbox", { id: "current:2", origin, status: "error" });
  await db.put("outbox", { id: "current:3", origin, status: "sent" });
  await db.put("outbox", { id: "legacy:4", status: "error" });
  assert.deepEqual(await db.pruneOutbox(origin), { removed: 2, kept: 2 });
  assert.deepEqual((await db.all("outbox")).map((row) => row.id).sort(), [
    "current:2",
    "current:3",
  ]);
  // Without a configured origin nothing is known to be stale, so nothing is dropped.
  assert.deepEqual(await db.pruneOutbox(""), { removed: 0, kept: 2 });
  assert.equal((await db.all("outbox")).length, 2);
});
test("first analysis persists result; reload and non-forced analysis use zero extra model calls", async () => {
  const { service, count, db } = await fixture();
  const first = await service.analyze(ref);
  assert.equal(first.record.source, "deepseek");
  assert.equal(count.model, 1);
  const second = await service.prepare(ref);
  assert.equal(second.record.source, "local-cache");
  const third = await service.analyze(ref);
  assert.equal(third.job.stage, "cached");
  assert.equal(count.model, 1);
  assert.equal(count.shared, 0);
  assert.equal((await db.stats()).apiCalls, 1);
  assert.equal((await db.stats()).cacheHits, 2);
  assert.equal(count.bili, 2, "reload checks metadata and subtitles afresh");
  assert.deepEqual(first.metrics, { apiCalls: 1, cacheHits: 0 });
  assert.deepEqual(third.metrics, { apiCalls: 1, cacheHits: 2 });
  await db.log({ type: "api-call", route: "unrelated-video" });
  assert.equal((await service.prepare(ref)).metrics.apiCalls, 1);
});
test("same-video requests share one in-flight job and model requests stay exclusive", async () => {
  const gate = deferred();
  const started = deferred();
  const ctx = await context();
  let calls = 0;
  const { service } = await fixture({
    model: {
      analyze: async () => {
        calls++;
        started.resolve();
        await gate.promise;
        return { labels: labels(ctx) };
      },
    },
  });
  const a = service.analyze(ref);
  const b = service.analyze(ref);
  assert.equal(a, b);
  await started.promise;
  await assert.rejects(service.analyze({ ...ref, page: 2 }), { code: "BUSY" });
  gate.resolve();
  await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.equal(service.resources.size, 0);
  assert.equal(service.inflight.size, 0);
});
test("context loads deduplicate independently", async () => {
  const gate = deferred();
  const ctx = await context();
  let calls = 0;
  const { service } = await fixture({
    bili: {
      load: async () => {
        calls++;
        await gate.promise;
        return ctx;
      },
    },
  });
  const a = service.load(ref);
  const b = service.load(ref);
  gate.resolve();
  await Promise.all([a, b]);
  assert.equal(calls, 1);
});
test("failed forced analysis retains old cache and records billed error usage", async () => {
  const { service, db, ctx } = await fixture();
  await service.analyze(ref);
  const before = await db.get("records", cacheKey(ctx));
  service.model = {
    analyze: async () => {
      throw new AppError("OUTPUT", "合成错误", { usage: { promptTokens: 99 } });
    },
  };
  await assert.rejects(service.analyze(ref, { force: true }), { code: "OUTPUT" });
  assert.deepEqual(await db.get("records", cacheKey(ctx)), before);
  const job = await db.get("jobs", service.route(ref));
  assert.equal(job.status, "error");
  assert.equal(job.usage.promptTokens, 99);
  assert.equal((await db.stats()).apiCalls, 2);
});
test("consent and automatic-analysis setting gate model access", async () => {
  for (const settings of [
    { ...defaults, consent: false },
    { ...defaults, apiKey: "" },
    { ...defaults, autoAnalyze: false },
  ]) {
    const { service, count, db } = await fixture({ settings: async () => settings });
    await assert.rejects(service.analyze(ref, { automatic: true }));
    assert.equal(count.model, 0);
    assert.equal((await db.stats()).apiCalls, 0);
  }
});
test("changed transcript cannot consume stale cache, and cached boundaries are rederived", async () => {
  const { service, db, ctx, count } = await fixture();
  await service.analyze(ref);
  const record = await db.get("records", cacheKey(ctx));
  record.segments[0].end = 90;
  record.video.duration = 1;
  await db.put("records", record);
  const cached = await service.prepare(ref);
  assert.equal(cached.record.segments[0].end, 20);
  assert.equal(cached.record.video.duration, 100);
  const other = { ...ctx, transcript_sha256: "a".repeat(64) };
  service.bili.load = async () => other;
  assert.equal((await service.prepare(ref)).record, null);
  assert.equal(count.model, 1);
});
test("shared hit becomes local cache and shared failure allows explicit local analysis", async () => {
  const ctx = await context();
  const hit = await fixture({
    settings: async () => ({ ...defaults, sharedRead: true }),
    shared: { lookup: async () => labels(ctx) },
  });
  assert.equal((await hit.service.analyze(ref)).record.source, "shared");
  assert.equal(hit.count.model, 0);
  assert.equal((await hit.service.prepare(ref)).record.source, "local-cache");
  const failed = await fixture({
    settings: async () => ({ ...defaults, sharedRead: true }),
    shared: {
      lookup: async () => {
        throw new AppError("SHARED_NETWORK", "共享服务暂时不可用");
      },
    },
  });
  assert.match((await failed.service.prepare(ref)).warning, /共享服务/);
  assert.equal((await failed.service.analyze(ref)).record.source, "deepseek");
  assert.equal(failed.count.model, 1);
});

test("bounded batch prefetch stores shared hits for subsequent local fast-path reads", async (t) => {
  const ctx = await context();
  const db = database();
  const videos = [
    { bvid: ctx.video.bvid, page: ctx.video.page },
    { bvid: "BV1WhE1zeEWH", page: 1 },
  ];
  let batchCalls = 0;
  const shared = {
    lookupByVideoBatch: async (requested) => {
      batchCalls++;
      assert.deepEqual(requested, videos);
      return [
        {
          ...videos[0],
          result: {
            schema_version: 1,
            status: "published",
            video: ctx.video,
            model: MODEL,
            prompt_version: PROMPT_VERSION,
            summary: "本地预取命中",
            segments: [{ start: 10, end: 20, brand: "品牌", confidence: 0.95 }],
            sections: [],
          },
        },
        { ...videos[1], result: null },
      ];
    },
  };
  const service = new AnalysisService({
    db,
    bili: { load: async () => assert.fail("prefetch must not load subtitles") },
    model: { analyze: async () => assert.fail("prefetch must not call the model") },
    shared,
    settings: async () => ({ ...defaults, sharedRead: true }),
  });
  t.after(async () => (await db.open()).close());

  assert.deepEqual(await service.prefetchByVideo(videos), { requested: 2, cached: 1 });
  assert.equal(batchCalls, 1);
  assert.equal((await service.prepare(videos[0])).record.source, "local-cache");
  assert.equal((await db.recordsByVideo(ctx.video.bvid, ctx.video.page)).length, 1);
  assert.deepEqual(
    await service.prefetchByVideo([
      ...videos,
      ...videos,
      ...videos,
      ...videos,
      ...videos,
      ...videos,
    ]),
    { requested: 0, cached: 0 },
  );
});
test("BV-first fast path serves the shared by-video result then the local copy without reading subtitles", async (t) => {
  const ctx = await context();
  let lookups = 0;
  const shared = {
    lookup: async () => null,
    lookupByVideo: async (video) => {
      lookups++;
      return {
        schema_version: 1,
        status: "published",
        video: {
          bvid: video.bvid,
          page: video.page,
          cid: ctx.video.cid,
          duration: 100,
          title: "合成",
          part: "P1",
        },
        model: "deepseek-flash",
        prompt_version: PROMPT_VERSION,
        summary: "视频总体摘要",
        topic: "话题",
        segments: [
          { start: 12, end: 40, brand: "某品牌", confidence: 0.95, reason: "口播推广" },
          { start: 60, end: 72, brand: "某品牌", confidence: 0.8, reason: "购买引导" },
        ],
      };
    },
  };
  const f = await fixture({
    shared,
    settings: async () => ({ ...defaults, sharedRead: true }),
    bili: {
      load: async () => {
        throw new AppError("NO_SUBTITLE", "fast path must not read subtitles");
      },
    },
  });
  t.after(async () => (await f.db.open()).close());

  const first = await f.service.prepare(ref);
  assert.equal(first.record.source, "shared");
  assert.equal(first.fastPath, true);
  assert.equal(first.record.segments.length, 2);
  assert.equal(first.record.segments[0].start, 12);
  assert.equal(first.record.segments[0].end, 40);
  assert.equal(first.record.segments[1].confidence, 0.8);
  assert.equal(first.record.summary, "视频总体摘要");
  assert.equal(f.count.model, 0);
  assert.equal(f.count.bili, 0);

  // Second load is served entirely from the local copy — no second server probe,
  // no subtitle read, no model call.
  const second = await f.service.prepare(ref);
  assert.equal(second.record.source, "local-cache");
  assert.equal(second.fastPath, true);
  assert.equal(lookups, 1);
  assert.equal(f.count.model, 0);
  assert.equal(f.count.bili, 0);
  assert.equal((await f.db.all("records")).length, 1);
});

test("the BV-only server probe is coalesced and briefly memoised", async (t) => {
  const ctx = await context();
  let lookups = 0;
  const shared = {
    lookup: async () => null,
    lookupByVideo: async (video) => {
      lookups++;
      // Hold the first probe open so a concurrent caller has to share it.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        schema_version: 1,
        status: "published",
        video: { bvid: video.bvid, page: video.page, cid: ctx.video.cid, duration: 100 },
        model: MODEL,
        prompt_version: PROMPT_VERSION,
        summary: "",
        segments: [{ start: 5, end: 20, brand: "", confidence: 1, reason: "" }],
      };
    },
  };
  const f = await fixture({
    shared,
    settings: async () => ({ ...defaults, sharedRead: true }),
    bili: { load: async () => assert.fail("the fast path must not read subtitles") },
  });
  t.after(async () => (await f.db.open()).close());

  // Two simultaneous probes for the same part collapse into one request.
  const [a, b] = await Promise.all([f.service.prepare(ref), f.service.prepare(ref)]);
  assert.equal(a.record.segments.length, 1);
  assert.equal(b.record.segments.length, 1);
  assert.equal(lookups, 1);

  // The memo keeps a repeat probe off the network within its short window.
  const third = await f.service.prepare(ref);
  assert.equal(third.fastPath, true);
  assert.equal(lookups, 1);
});

test("a BV-only miss is memoised for less time than a hit", async (t) => {
  const ctx = await context();
  let lookups = 0;
  const f = await fixture({
    shared: {
      lookup: async () => null,
      lookupByVideo: async () => {
        lookups++;
        return null;
      },
    },
    settings: async () => ({ ...defaults, sharedRead: true }),
    bili: { load: async () => ({ ...ctx, cues: [] }) },
  });
  t.after(async () => (await f.db.open()).close());

  await f.service.prepare(ref);
  await f.service.prepare(ref);
  assert.equal(lookups, 1);
  const entry = [...f.service.videoProbe.values()][0];
  assert.ok(entry.expiresAt - Date.now() <= 5000, "a miss must expire within 5 seconds");
});

test("keyless cache mode applies shared and zero-ad records with model consent disabled", async () => {
  for (const zeroAds of [false, true]) {
    const ctx = await context();
    const remote = { ...labels(ctx), ...(zeroAds ? { segments: [] } : {}) };
    const f = await fixture({
      settings: async () => ({ ...defaults, apiKey: "", consent: false, sharedRead: true }),
      shared: {
        lookup: async () => remote,
        upload: () => assert.fail("Cache reads keep upload dormant"),
      },
    });
    const result = await f.service.prepare(ref);
    assert.equal(result.record.source, "shared");
    assert.equal(result.record.segments.length, zeroAds ? 0 : 1);
    assert.equal((await f.service.prepare(ref)).record.source, "local-cache");
    assert.equal(f.count.model, 0);
    assert.equal((await f.db.stats()).apiCalls, 0);
  }
});

test("keyless cache miss and unavailable shared records remain cache-only results", async () => {
  const f = await fixture({
    settings: async () => ({ ...defaults, apiKey: "", consent: false, sharedRead: true }),
  });
  const miss = await f.service.prepare(ref);
  assert.equal(miss.record, null);
  assert.match(miss.notice, /共享缓存暂未收录/);
  assert.equal(f.count.model, 0);
  f.service.shared.lookup = async () => ({ ...labels(f.ctx), transcript_sha256: "0".repeat(64) });
  const invalid = await f.service.prepare(ref);
  assert.equal(invalid.record, null);
  assert.match(invalid.warning, /不匹配/);
  assert.equal((await f.db.all("records")).length, 0);
  assert.equal((await f.db.stats()).apiCalls, 0);
});
test("outbox retries keep idempotency and confirmed submissions are reused", async () => {
  const shared = new SharedClient();
  const { service, db } = await fixture({
    shared,
    settings: async () => ({
      ...defaults,
      sharedUpload: true,
      sharedBaseUrl: "https://cache.example.com",
    }),
  });
  const result = await service.analyze(ref);
  let calls = 0;
  shared.upload = async () => {
    calls++;
    if (calls === 1) {
      throw new AppError("SHARED_NETWORK", "暂时不可用");
    }
    return { schema_version: 1, status: "pending", submission_id: "one" };
  };
  await assert.rejects(service.upload(result.record.key));
  const failed = (await db.all("outbox"))[0];
  assert.equal(failed.status, "error");
  assert.equal((await service.upload(result.record.key)).submission_id, "one");
  assert.equal((await db.all("outbox"))[0].id, failed.id);
  await service.upload(result.record.key);
  assert.equal(calls, 2);
});
test("changing shared servers keeps separate receipts and stable per-payload HTTP keys", async () => {
  const shared = new SharedClient();
  let origin = "https://a.example.com";
  const { service, db } = await fixture({
    shared,
    settings: async () => ({ ...defaults, sharedUpload: true, sharedBaseUrl: origin }),
  });
  const result = await service.analyze(ref);
  const calls = [];
  shared.upload = async (candidate, settings) => {
    calls.push({ key: candidate.id, origin: settings.sharedBaseUrl });
    return { schema_version: 1, status: "pending", submission_id: settings.sharedBaseUrl };
  };
  assert.equal((await service.upload(result.record.key)).submission_id, "https://a.example.com");
  origin = "https://b.example.com";
  assert.equal((await service.upload(result.record.key)).submission_id, "https://b.example.com");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].key, calls[1].key);
  assert.equal((await db.all("outbox")).length, 2);
  origin = "https://a.example.com";
  assert.equal((await service.upload(result.record.key)).submission_id, "https://a.example.com");
  assert.equal(calls.length, 2);
});

test("uploader and tag filter short-circuits subtitle, ASR and model work", async (t) => {
  const ctx = await context();
  const db = database();
  const count = { bili: 0, model: 0 };
  const video = { ...ctx.video };
  const service = new AnalysisService({
    db,
    bili: {
      metadata: async () => ({
        meta: { owner: { name: "老番茄" }, tagname: ["科技数码"] },
        video,
      }),
      load: async () => {
        count.bili++;
        return ctx;
      },
    },
    model: {
      analyze: async () => {
        count.model++;
        return { labels: labels(ctx), usage: { promptTokens: 10 }, elapsedMs: 1 };
      },
    },
    shared: { lookup: async () => null },
    settings: async () => ({
      ...defaults,
      filterEnabled: true,
      filterUploaders: ["老番茄"],
      filterTags: [],
    }),
  });
  t.after(async () => (await db.open()).close());

  const prepared = await service.prepare(ref);
  assert.equal(prepared.record, null);
  assert.equal(prepared.filtered, true);
  assert.match(prepared.notice, /已按名单过滤/);
  // 命中过滤名单时不应读取字幕、转写或请求模型。
  assert.equal(count.bili, 0);
  assert.equal(count.model, 0);

  const analyzed = await service.analyze(ref);
  assert.equal(analyzed.record, null);
  assert.equal(analyzed.job.stage, "filtered");
  assert.equal(count.model, 0);
});

for (const [duration, transcriptCharacters] of [
  [2401, 100],
  [2400, 120001],
]) {
  test(`automatic analysis defers ${duration}s / ${transcriptCharacters} characters before calling the model`, async (t) => {
    const f = await fixture({ settings: async () => ({ ...defaults, autoAnalyze: true }) });
    t.after(async () => (await f.db.open()).close());
    f.service.bili.load = async () => ({
      ...f.ctx,
      video: { ...f.ctx.video, duration },
      transcriptCharacters,
    });
    const result = await f.service.analyze(ref, { automatic: true });
    assert.equal(result.record, null);
    assert.match(result.notice, /视频页确认/);
    assert.match(result.notice, /Token/);
    assert.equal(f.count.model, 0);
  });
}

test("manual correction of a shared marker can be submitted for review without AI use", async (t) => {
  const requests = [];
  const shared = new SharedClient(
    async (url, init) => {
      requests.push({ url: new URL(url), init });
      return new Response(
        JSON.stringify({ schema_version: 1, status: "pending", submission_id: "report-1" }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
    async () => true,
  );
  const f = await fixture({
    shared,
    settings: async () => ({ ...defaults, sharedUpload: true, autoUpload: false }),
  });
  t.after(async () => (await f.db.open()).close());
  const original = { ...f.service.makeRecord(f.ctx, labels(f.ctx)), source: "shared" };
  await f.db.put("records", original);
  await f.service.editRecord(original.key, {
    summary: "人工纠正广告结果",
    segments: [
      { start_id: 2, end_id: 3, start: 12, end: 18, brand: "人工修正品牌", reason: "人工核实" },
    ],
  });
  const result = await f.service.upload(original.key);
  assert.equal(result.status, "pending");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, "/v1/reports");
  const body = JSON.parse(requests[0].init.body);
  assert.equal(body.original.transcript_sha256, original.transcript_sha256);
  assert.equal(body.candidate.labels.segments[0].brand, "人工修正品牌");
  assert.equal(f.count.model, 0);
});
test("manual edit rewrites segments locally, marks them manual and keeps cache identity", async (t) => {
  const f = await fixture();
  t.after(async () => (await f.db.open()).close());
  const created = await f.service.analyze(ref);
  assert.equal(f.count.model, 1);
  const { record } = created;
  const edited = await f.service.editRecord(record.key, {
    segments: [{ start_id: 2, end_id: 3, start: 11.5, end: 19, brand: "改后品牌", reason: "手动" }],
    summary: "手动修正后的说明",
  });
  assert.equal(edited.record.segments.length, 1);
  assert.equal(edited.record.segments[0].brand, "改后品牌");
  assert.equal(edited.record.segments[0].manual, true);
  assert.equal(edited.record.segments[0].start, 11.5);
  assert.equal(edited.record.summary, "手动修正后的说明");
  // Identity stays stable so the edited record replaces the original in place.
  assert.equal(edited.record.key, record.key);
  const stored = await f.db.get("records", record.key);
  assert.equal(stored.segments[0].brand, "改后品牌");
  assert.equal(stored.manual, true);
  // Editing never spends a model call.
  assert.equal(f.count.model, 1);
  // Clearing all segments marks a "no ads" record.
  const cleared = await f.service.editRecord(record.key, { segments: [] });
  assert.equal(cleared.record.segments.length, 0);
});

test("transcript returns cached cues and analysis persists the model topic", async (t) => {
  const f = await fixture({
    model: {
      analyze: async () => ({
        labels: labels(f.ctx),
        usage: { promptTokens: 1000 },
        elapsedMs: 10,
        explanation: { topic: "科技数码测评", blocks: [] },
      }),
    },
  });
  t.after(async () => (await f.db.open()).close());
  // The model topic survives into the stored record and the public projection.
  const created = await f.service.analyze(ref);
  assert.equal(created.record.topic, "科技数码测评");
  // Transcript is served from the persisted context (no extra subtitle fetch).
  const data = await f.service.transcript(ref);
  assert.ok(data, "transcript available after load");
  assert.equal(data.cues.length, f.ctx.cues.length);
  assert.equal(data.source, f.ctx.source);
});

test("outline mode stores sections locally under its own cache identity", async (t) => {
  const ctx = await context();
  const sections = [
    { start_id: 1, end_id: 1, start: 0, end: 10, title: "开场", summary: "交代主题。" },
    { start_id: 4, end_id: 4, start: 20, end: 30, title: "正题", summary: "继续讲。" },
  ];
  let received = null;
  const settings = { ...defaults, outlineEnabled: true };
  const f = await fixture({
    settings: async () => settings,
    model: {
      analyze: async (_context, _key, options) => {
        received = options;
        return { labels: labels(ctx), sections, usage: { promptTokens: 2000 }, elapsedMs: 5 };
      },
    },
  });
  t.after(async () => (await f.db.open()).close());

  const created = await f.service.analyze(ref);
  assert.equal(received.outline, true, "outline mode reaches the model client");
  assert.equal(created.record.promptVersion, OUTLINE_PROMPT_VERSION);
  assert.equal(created.record.sections.length, 2);
  assert.equal(created.record.sections[0].title, "开场");
  assert.equal(created.record.key, cacheKey(ctx, MODEL, OUTLINE_PROMPT_VERSION));
  assert.match(created.job.message, /已生成 2 段提纲/);

  // The same video in ad-only mode keeps a separate record instead of overwriting the outline.
  const adOnly = await fixture({ settings: async () => ({ ...defaults, outlineEnabled: false }) });
  t.after(async () => (await adOnly.db.open()).close());
  const plain = await adOnly.service.analyze(ref);
  assert.equal(plain.record.promptVersion, PROMPT_VERSION);
  assert.deepEqual(plain.record.sections, []);
  assert.notEqual(plain.record.key, created.record.key);
});

test("outline records upload their sections next to the ad labels", async (t) => {
  const ctx = await context();
  const sections = [
    { start_id: 1, end_id: 1, start: 0, end: 10, title: "开场", summary: "交代主题。" },
    { start_id: 4, end_id: 4, start: 20, end: 30, title: "正题", summary: "继续讲。" },
  ];
  const f = await uploadFixture({
    settings: async () => ({
      ...defaults,
      outlineEnabled: true,
      sharedUpload: true,
      autoUpload: true,
    }),
    model: {
      analyze: async () => ({
        labels: labels(ctx),
        sections,
        topic: "合成测试视频",
        usage: { promptTokens: 2000 },
        elapsedMs: 5,
      }),
    },
  });
  t.after(async () => (await f.db.open()).close());
  const created = await f.service.analyze(ref);
  // The outline travels through the same shared path as ad-only records.
  assert.equal(f.requests.length, 1);
  const payload = JSON.parse(f.requests[0].init.body);
  assert.equal(payload.prompt_version, OUTLINE_PROMPT_VERSION);
  assert.equal(payload.topic, "合成测试视频");
  assert.deepEqual(payload.sections, [
    { start: 0, end: 10, title: "开场", summary: "交代主题。" },
    { start: 20, end: 30, title: "正题", summary: "继续讲。" },
  ]);
  assert.equal(payload.segments.length, created.record.segments.length);
  // Ad-only payloads keep their previous shape: no topic, no sections keys.
  const adOnly = await uploadFixture();
  t.after(async () => (await adOnly.db.open()).close());
  await adOnly.service.analyze(ref);
  const plain = JSON.parse(adOnly.requests[0].init.body);
  assert.equal(Object.hasOwn(plain, "sections"), false);
  assert.equal(Object.hasOwn(plain, "topic"), false);
  assert.equal(plain.prompt_version, PROMPT_VERSION);
});

test("a custom provider uploads its real model identity", async (t) => {
  const ctx = await context();
  // Both the local record and shared payload keep the producer's model name.
  const settings = {
    ...defaults,
    apiModel: "hy4flash-free",
    apiProvider: "custom",
    sharedUpload: true,
    autoUpload: true,
  };
  const f = await uploadFixture({
    settings: async () => settings,
    model: {
      analyze: async () => ({
        labels: labels(ctx),
        model: "hy4flash-free",
        usage: { promptTokens: 1000 },
        elapsedMs: 5,
      }),
    },
  });
  t.after(async () => (await f.db.open()).close());

  const created = await f.service.analyze(ref);
  // The local record stays keyed to the user's own model so their cache is per-model.
  assert.equal(created.record.model, "hy4flash-free");
  assert.equal(created.record.key, cacheKey(ctx, "hy4flash-free", PROMPT_VERSION));
  assert.equal(f.requests.length, 1);
  const payload = JSON.parse(f.requests[0].init.body);
  assert.equal(payload.model, "hy4flash-free");
  assert.equal(payload.prompt_version, PROMPT_VERSION);
});

test("a custom provider can read published shared records", async (t) => {
  const ctx = await context();
  const f = await fixture({
    settings: async () => ({
      ...defaults,
      apiModel: "hy4flash-free",
      apiProvider: "custom",
      sharedRead: true,
    }),
    shared: { lookup: async () => labels(ctx) },
  });
  t.after(async () => (await f.db.open()).close());

  const result = await f.service.prepare(ref);
  assert.equal(result.record.source, "shared");
  assert.equal(result.record.model, MODEL);
  assert.equal(result.record.key, cacheKey(ctx, "hy4flash-free"));
  assert.equal(f.count.model, 0, "a shared hit needs no model call");
});

test("syncPending backfills records analysed before upload was enabled", async (t) => {
  const f = await uploadFixture();
  t.after(async () => (await f.db.open()).close());
  // Analyse with the upload switches off: the record is stored but never submitted.
  f.settings.sharedUpload = false;
  f.settings.autoUpload = false;
  const first = await f.service.analyze(ref);
  assert.equal(first.job.status, "done");
  assert.equal(f.requests.length, 0);
  assert.deepEqual(
    await f.service.syncPending({ automatic: true }),
    { total: 0, sent: 0, failed: 0, skipped: 0 },
    "nothing is swept while uploads stay disabled",
  );
  // Turning the switches on drains the earlier record without a manual click.
  f.settings.sharedUpload = true;
  f.settings.autoUpload = true;
  const swept = await f.service.syncPending({ automatic: true });
  assert.deepEqual(swept, { total: 1, sent: 1, failed: 0, skipped: 0 });
  assert.equal(f.requests.length, 1);
  assert.equal(new URL(f.requests[0].url).pathname, "/v1/candidates");
  assert.equal((await f.db.all("outbox"))[0].status, "sent");
  // A second sweep reuses the receipt instead of resubmitting the same payload.
  const again = await f.service.syncPending({ automatic: true });
  assert.deepEqual(again, { total: 1, sent: 0, failed: 0, skipped: 1 });
  assert.equal(f.requests.length, 1);
});

test("concurrent syncPending calls share one sweep instead of double submitting", async (t) => {
  const f = await uploadFixture();
  t.after(async () => (await f.db.open()).close());
  f.settings.sharedUpload = false;
  f.settings.autoUpload = false;
  await f.service.analyze(ref);
  f.settings.sharedUpload = true;
  f.settings.autoUpload = true;
  // A settings save, a finished analysis and a manual sweep can all ask at once.
  const results = await Promise.all([
    f.service.syncPending({ automatic: true }),
    f.service.syncPending({ automatic: true }),
    f.service.syncPending({ automatic: true }),
  ]);
  for (const result of results) {
    assert.deepEqual(result, { total: 1, sent: 1, failed: 0, skipped: 0 });
  }
  assert.equal(f.requests.length, 1, "the shared lock submits the payload once");
});

test("syncPending records a failure without aborting and retries it later", async (t) => {
  const f = await uploadFixture();
  t.after(async () => (await f.db.open()).close());
  f.settings.sharedUpload = false;
  f.settings.autoUpload = false;
  await f.service.analyze(ref);
  f.settings.sharedUpload = true;
  f.settings.autoUpload = true;
  const original = f.shared.upload.bind(f.shared);
  f.shared.upload = async () => {
    throw new AppError("SHARED_NETWORK", "共享服务暂时不可用，本地数据仍可使用。");
  };
  const failed = await f.service.syncPending({ automatic: true });
  assert.deepEqual(failed, { total: 1, sent: 0, failed: 1, skipped: 0 });
  assert.equal((await f.db.all("outbox"))[0].status, "error");
  assert.equal(f.requests.length, 0, "the failing transport never reached the network");
  // The failed row stays pending, so the next sweep retries it.
  f.shared.upload = original;
  const retried = await f.service.syncPending({ automatic: true });
  assert.deepEqual(retried, { total: 1, sent: 1, failed: 0, skipped: 0 });
  assert.equal(f.requests.length, 1);
});

test("a manual edit drops its stale receipt so the next sweep resubmits", async (t) => {
  const f = await uploadFixture();
  t.after(async () => (await f.db.open()).close());
  f.settings.sharedUpload = false;
  f.settings.autoUpload = false;
  const created = await f.service.analyze(ref);
  f.settings.sharedUpload = true;
  f.settings.autoUpload = true;
  await f.service.syncPending({ automatic: true });
  assert.equal(f.requests.length, 1);
  assert.equal((await f.db.all("outbox"))[0].status, "sent");
  // Correcting the markers changes the payload, so the old receipt must go.
  await f.service.editRecord(created.record.key, {
    segments: [{ start_id: 2, end_id: 3, start: 11.5, end: 19, brand: "改后品牌", reason: "手动" }],
  });
  assert.deepEqual(await f.db.all("outbox"), []);
  const swept = await f.service.syncPending({ automatic: true });
  assert.deepEqual(swept, { total: 1, sent: 1, failed: 0, skipped: 0 });
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(f.requests[1].init.body).segments[0].brand, "改后品牌");
});

test("billed failure survives repeated automatic reloads but manual retry is immediate", async () => {
  const settings = async () => ({ ...defaults, autoAnalyze: true });
  const { service, db } = await fixture({ settings });
  service.model.analyze = async () => {
    throw new AppError("OUTPUT", "invalid result", { usage: { promptTokens: 123 } });
  };
  await assert.rejects(service.analyze(ref, { automatic: true }), { code: "OUTPUT" });
  const next = await fixture({ db, settings });
  for (let i = 0; i < 2; i++) {
    const result = await next.service.analyze(ref, { automatic: true });
    assert.equal(next.count.model, 0, "reload must not bill again");
    assert.equal(result.job.stage, "retry-paused");
    assert.match(result.notice, /手动/);
  }
  assert.equal((await db.stats()).apiCalls, 1);
  const manual = await next.service.analyze(ref);
  assert.ok(manual.record);
  assert.equal(next.count.model, 1);
  const cached = await next.service.analyze(ref, { automatic: true });
  assert.equal(cached.job.stage, "cached");
  assert.equal((await db.stats()).apiCalls, 2);
});

test("interrupted model call does not restart automatically after worker recovery", async () => {
  const settings = async () => ({ ...defaults, autoAnalyze: true });
  const { service, db, ctx } = await fixture({ settings });
  // Snapshot the durable job as seen by a replacement worker, before any reply.
  const recovered = database();
  service.model.analyze = async () => {
    await recovered.put("jobs", await db.get("jobs", service.route(ref)));
    return { labels: labels(ctx) };
  };
  await service.analyze(ref);
  await recovered.recoverJobs();
  const next = await fixture({ db: recovered, settings });
  const result = await next.service.analyze(ref, { automatic: true });
  assert.equal(next.count.model, 0);
  assert.equal(result.job.stage, "retry-paused");
});

test("automatic retry window expires without being extended by refresh", async (t) => {
  const settings = async () => ({ ...defaults, autoAnalyze: true });
  const { service, db } = await fixture({ settings });
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  service.model.analyze = async () => {
    throw new AppError("NETWORK", "timeout");
  };
  await assert.rejects(service.analyze(ref), { code: "NETWORK" });
  const next = await fixture({ db, settings });
  clock.mock.mockImplementation(() => now + 599_999);
  assert.equal((await next.service.analyze(ref, { automatic: true })).job.stage, "retry-paused");
  clock.mock.mockImplementation(() => now + 600_000);
  assert.ok((await next.service.analyze(ref, { automatic: true })).record);
  assert.equal(next.count.model, 1);
});

test("an automatic request and repeated manual clicks share one model call", async () => {
  const settings = async () => ({ ...defaults, autoAnalyze: true });
  const { service, count, db } = await fixture({ settings });
  const first = service.analyze(ref, { automatic: true });
  const manual = service.analyze(ref);
  const forced = service.analyze(ref, { force: true });
  const results = await Promise.all([first, manual, forced]);
  assert.ok(results.every((item) => item.record && item.job.id === results[0].job.id));
  assert.equal(count.model, 1);
  assert.equal((await db.stats()).apiCalls, 1);
});

test("failed consent preflight does not pause a later authorized automatic request", async () => {
  let consent = false;
  const settings = async () => ({ ...defaults, autoAnalyze: true, consent });
  const { service, count } = await fixture({ settings });
  await assert.rejects(service.analyze(ref, { automatic: true }), { code: "CONSENT" });
  consent = true;
  assert.ok((await service.analyze(ref, { automatic: true })).record);
  assert.equal(count.model, 1);
});

test("changed subtitles can run without removing the previous transcript retry guard", async () => {
  const settings = async () => ({ ...defaults, autoAnalyze: true });
  const { service, db, ctx } = await fixture({ settings });
  service.model.analyze = async () => {
    throw new AppError("NETWORK", "timeout");
  };
  await assert.rejects(service.analyze(ref), { code: "NETWORK" });
  const changed = { ...ctx, transcript_sha256: "b".repeat(64) };
  const next = await fixture({
    db,
    settings,
    bili: { load: async () => changed },
    model: { analyze: async () => ({ labels: labels(changed) }) },
  });
  assert.ok((await next.service.analyze(ref, { automatic: true })).record);
  const original = await fixture({ db, settings });
  const retry = await original.service.analyze(ref, { automatic: true });
  assert.equal(retry.job.stage, "retry-paused");
  assert.equal((await db.stats()).apiCalls, 2);
});
