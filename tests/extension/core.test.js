import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonical,
  hash,
  normalize,
  fromUrl,
  pageRouteFromUrl,
  identity,
  validateLabels,
  parseOutput,
  sharedOrigin,
  validateSettings,
  usageCost,
  safeError,
  publicRecord,
  migrateSharedSettings,
  apiOriginPattern,
  compactRecord,
  expandRecord,
} from "../../extension/lib/core.js";
import {
  publicSettings,
  trustedUI,
  verifyPage,
  verifyPageRoute,
} from "../../extension/lib/messaging.js";
import { context, labels, body, video, ref, defaults, usage } from "./fixtures.js";
import {
  DEFAULT_SETTINGS,
  DEFAULT_SHARED_URL,
  RETIRED_SHARED_URLS,
  SETTINGS_VERSION,
} from "../../extension/lib/constants.js";

test("automatic upload defaults on, preserves opt-outs and remains behind the upload master switch", () => {
  assert.equal(DEFAULT_SETTINGS.autoUpload, true);
  const legacy = { ...defaults };
  delete legacy.autoUpload;
  const migrated = migrateSharedSettings(legacy, SETTINGS_VERSION);
  assert.equal(migrated.autoUpload, true);
  assert.equal(migrated.sharedUpload, false);
  assert.equal(validateSettings({ autoUpload: false }).autoUpload, false);
  assert.equal(migrateSharedSettings({ autoUpload: false }, 0).autoUpload, false);
  assert.equal(publicSettings(validateSettings({ autoUpload: false })).autoUpload, false);
  for (const autoUpload of ["true", 1, null]) {
    assert.throws(() => validateSettings({ autoUpload }), { code: "SETTINGS" });
  }
});

test("online defaults migrate once and preserve custom servers and later opt-outs", () => {
  const legacy = {
    ...defaults,
    sharedBaseUrl: "",
    sharedRead: false,
    sharedUpload: false,
    autoSkip: true,
  };
  const migrated = migrateSharedSettings(legacy, 0);
  assert.equal(migrated.sharedBaseUrl, DEFAULT_SHARED_URL);
  assert.equal(migrated.sharedRead, true);
  assert.equal(migrated.sharedUpload, true);
  assert.equal(migrated.autoSkip, true);
  assert.equal(migrated.apiKey, undefined);
  const custom = { ...legacy, sharedBaseUrl: "https://private.example.com" };
  assert.equal(migrateSharedSettings(custom, 0).sharedRead, false);
  assert.equal(migrateSharedSettings(custom, 0).sharedBaseUrl, custom.sharedBaseUrl);
  const disabled = { ...migrated, sharedRead: false, sharedUpload: false };
  assert.deepEqual(migrateSharedSettings(disabled, SETTINGS_VERSION), disabled);
});

test("retired built-in hosts move to the current default without touching custom servers", () => {
  // Every host an earlier build shipped as the built-in service is dead now, so an
  // install still pointing at one must be moved instead of silently failing lookups.
  for (const retired of RETIRED_SHARED_URLS) {
    const stored = { ...defaults, sharedBaseUrl: retired };
    const migrated = migrateSharedSettings(stored, SETTINGS_VERSION - 1);
    assert.equal(migrated.sharedBaseUrl, DEFAULT_SHARED_URL, retired);
    // A switch the user turned off stays off; only the dead host is replaced.
    assert.equal(migrated.sharedRead, stored.sharedRead, retired);
  }
  // A domain the user typed is theirs: only the built-in hosts are rewritten.
  const custom = { ...defaults, sharedBaseUrl: "https://cache.example.com" };
  const kept = migrateSharedSettings(custom, SETTINGS_VERSION - 1);
  assert.equal(kept.sharedBaseUrl, custom.sharedBaseUrl);
  assert.equal(migrateSharedSettings(custom, SETTINGS_VERSION).sharedBaseUrl, custom.sharedBaseUrl);
});

test("stable canonical hash and subtitle normalization", async () => {
  assert.equal(canonical({ b: 2, a: [1, "中"] }), '{"a":[1,"中"],"b":2}');
  assert.equal(await hash({ b: 2, a: 1 }), await hash({ a: 1, b: 2 }));
  const ctx = await context();
  assert.equal(ctx.cues[0].id, 1);
  assert.match(ctx.transcript_sha256, /^[a-f0-9]{64}$/);
  assert.equal(ctx.transcript_sha256, (await context()).transcript_sha256);
  assert.notEqual(
    ctx.transcript_sha256,
    (await normalize({ ...video, cid: 99 }, body)).transcript_sha256,
  );
  assert.notEqual(
    ctx.transcript_sha256,
    (
      await normalize(
        video,
        body.map((c, i) => ({ ...c, content: c.content + i })),
      )
    ).transcript_sha256,
  );
});
test("subtitle normalization accepts transcripts beyond the former 120k limit and reports their size", async () => {
  const longVideo = { ...video, duration: 200 };
  const longBody = Array.from({ length: 13 }, (_, index) => ({
    from: index * 10,
    to: index * 10 + 1,
    content: "x".repeat(10000),
  }));
  const result = await normalize(longVideo, longBody);
  assert.equal(result.cues.length, 13);
  assert.equal(result.transcriptCharacters, 130000);
});

test("invalid subtitle times, ordering, text and limits fail closed", async () => {
  for (const cues of [
    [],
    [{ from: -1, to: 2, content: "x" }],
    [{ from: 2, to: 1, content: "x" }],
    [{ from: 0, to: 102, content: "x" }],
    [{ from: NaN, to: 2, content: "x" }],
    [{ from: 0, to: 1, content: " " }],
    [
      { from: 2, to: 4, content: "x" },
      { from: 1, to: 3, content: "y" },
    ],
  ]) {
    await assert.rejects(normalize(video, cues));
  }
  await assert.rejects(normalize({ ...video, cid: "1" }, body));
  await assert.rejects(normalize(video, [{ from: 0, to: 1, content: "字".repeat(10001) }]));
});
test("URL identity pins host and exact BV/P", () => {
  assert.deepEqual(fromUrl(`https://www.bilibili.com/video/${ref.bvid}/?p=2`), { ...ref, page: 2 });
  for (const value of [
    `http://www.bilibili.com/video/${ref.bvid}`,
    `https://evil.test/video/${ref.bvid}`,
    `https://www.bilibili.com/video/${ref.bvid}other`,
    `https://www.bilibili.com/video/${ref.bvid}?p=1.2`,
    `https://www.bilibili.com/video/${ref.bvid}?p=1001`,
  ]) {
    assert.equal(fromUrl(value), null);
  }
  assert.throws(() => identity({ ...ref, page: 0 }));
});
test("supported Bilibili routes identify list and episode navigation without guessing pages", () => {
  assert.deepEqual(
    pageRouteFromUrl(`https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=202`),
    { kind: "list", route: `list:${ref.bvid}:202`, bvid: ref.bvid, oid: 202 },
  );
  assert.deepEqual(pageRouteFromUrl("https://www.bilibili.com/bangumi/play/ep123456"), {
    kind: "bangumi",
    route: "bangumi:ep123456",
    episodeId: 123456,
  });
  for (const value of [
    "https://www.bilibili.com/list/watchlater?bvid=invalid&oid=202",
    `https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=0`,
    "https://www.bilibili.com/bangumi/play/ss123456",
    "https://evil.test/bangumi/play/ep123456",
    "http://www.bilibili.com/bangumi/play/ep123456",
  ]) {
    assert.equal(pageRouteFromUrl(value), null);
  }
});
test("labels bind to context and derive exact subtitle boundaries", async () => {
  const ctx = await context();
  const value = labels(ctx);
  const parsed = validateLabels(ctx, value);
  assert.equal(parsed.segments[0].start, 10);
  assert.equal(parsed.segments[0].end, 20);
  assert.deepEqual(parsed.segments[0].evidence, ctx.cues.slice(1, 3));
  assert.deepEqual(validateLabels(ctx, { ...value, segments: [] }).segments, []);
  assert.throws(() => validateLabels(ctx, { ...value, transcript_sha256: "wrong" }), {
    code: "BINDING",
  });
  assert.throws(() => validateLabels(ctx, { ...value, video_key: "wrong" }));
  assert.throws(() => validateLabels(ctx, { ...value, apiKey: "unexpected" }));
});
test("strict validation rejects arbitrary timestamps, overlap, invalid evidence and confidence", async () => {
  const ctx = await context();
  const value = labels(ctx);
  const seg = value.segments[0];
  for (const change of [
    { start: 1 },
    { start_id: 0 },
    { end_id: 5 },
    { start_id: 3, end_id: 2 },
    { confidence: NaN },
    { confidence: 1.1 },
    { confidence: "0.9" },
    { brand: "" },
    { reason: "" },
    { evidence_ids: null },
    { evidence_ids: [1] },
    { evidence_ids: [2.5] },
  ]) {
    assert.throws(() => validateLabels(ctx, { ...value, segments: [{ ...seg, ...change }] }));
  }
  assert.throws(() => validateLabels(ctx, { ...value, segments: [seg, seg] }));
  assert.throws(() => parseOutput("```json\n{}\n```"));
});
test("settings allowlist, explicit opt-in and public HTTPS origin validation", () => {
  assert.equal(validateSettings({ apiKey: "secret" }).apiKey, undefined);
  assert.equal(validateSettings().autoSkip, false);
  assert.equal(validateSettings().sharedRead, true);
  assert.throws(() => validateSettings({ autoAnalyze: true }));
  assert.throws(() => validateSettings({ sharedUpload: true, sharedBaseUrl: "" }));
  assert.throws(() => validateSettings({ confidenceThreshold: 0.2 }));
  assert.equal(sharedOrigin("https://cache.example.com/"), "https://cache.example.com");
  for (const url of [
    "http://cache.example.com",
    "https://127.0.0.1",
    "https://localhost",
    "https://x.local",
    "https://x.internal",
    "https://u:p@cache.example.com",
    "https://cache.example.com/path",
    "https://cache.example.com:8443",
    "https://cache.example.com/?a=b",
  ]) {
    assert.throws(() => sharedOrigin(url));
  }
});
test("usage estimates account for cache hits and protect against malformed accounting", () => {
  const result = usageCost(usage);
  assert.equal(result.offPeakCny, 0.001302);
  assert.equal(result.peakCny, 0.002604);
  assert.equal(result.cacheBasis, "measured");
  assert.equal(
    usageCost({ prompt_tokens: 1000, completion_tokens: 100 }).cacheBasis,
    "all-miss-estimate",
  );
  assert.throws(() => usageCost({ ...usage, prompt_cache_hit_tokens: 200 }));
  assert.throws(() => usageCost({ prompt_tokens: -1, completion_tokens: 0 }));
});
test("secret fields stay outside page-facing settings, records and generic errors", () => {
  const projected = publicSettings({
    ...defaults,
    sharedToken: "private-shared",
    surprise: "private-extra",
  });
  assert.equal(projected.hasKey, true);
  assert.equal(projected.apiKey, undefined);
  assert.equal(projected.sharedToken, undefined);
  assert.equal(projected.surprise, undefined);
  assert.equal(
    publicRecord({ source: "deepseek", apiKey: "private", labels: {} }).apiKey,
    undefined,
  );
  assert.equal(publicRecord({ source: "deepseek", labels: {} }).labels, undefined);
  assert.equal(
    JSON.stringify(safeError(new Error("private-secret"))).includes("private-secret"),
    false,
  );
});
test("sender validation separates extension UI from top-frame matching video pages", () => {
  const runtime = {
    id: "test-extension",
    getURL: (path) => `chrome-extension://test-extension/${path}`,
  };
  const sender = {
    id: runtime.id,
    url: `https://www.bilibili.com/video/${ref.bvid}`,
    frameId: 0,
    tab: { id: 1 },
  };
  assert.deepEqual(verifyPage(sender, ref, runtime.id), ref);
  for (const bad of [
    { ...sender, frameId: 1 },
    { ...sender, id: "other" },
    { ...sender, tab: undefined },
    { ...sender, url: `https://evil.test/video/${ref.bvid}` },
  ]) {
    assert.throws(() => verifyPage(bad, ref, runtime.id));
  }
  assert.throws(() => verifyPage(sender, { ...ref, page: 2 }, runtime.id));
  const listUrl = `https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=202`;
  const listRoute = pageRouteFromUrl(listUrl);
  assert.deepEqual(verifyPageRoute(sender, listRoute, runtime.id, listUrl), listRoute);
  assert.throws(
    () => verifyPageRoute(sender, { ...listRoute, bvid: "BV1WhE1zeEWH" }, runtime.id, listUrl),
    { code: "SENDER" },
  );
  assert.throws(
    () => verifyPageRoute(sender, { ...listRoute, route: "list:other:202" }, runtime.id, listUrl),
    { code: "SENDER" },
  );
  assert.deepEqual(
    verifyPageRoute(
      sender,
      pageRouteFromUrl("https://www.bilibili.com/bangumi/play/ep123456"),
      runtime.id,
      "https://www.bilibili.com/bangumi/play/ep123456",
    ),
    { kind: "bangumi", route: "bangumi:ep123456", episodeId: 123456 },
  );
  assert.equal(trustedUI(sender, runtime), false);
  assert.equal(
    trustedUI({ id: runtime.id, url: runtime.getURL("options.html#cache") }, runtime),
    true,
  );
  assert.equal(
    trustedUI({ id: runtime.id, url: runtime.getURL("options.html/evil") }, runtime),
    false,
  );
  assert.equal(trustedUI({ id: "other", url: runtime.getURL("popup.html") }, runtime), false);
});
test("SPA authorization uses current Chrome tab URL while preserving sender origin checks", () => {
  const original = {
    id: "self",
    frameId: 0,
    tab: { id: 1 },
    url: `https://www.bilibili.com/video/${ref.bvid}`,
  };
  const next = { bvid: "BV1WhE1zeEWH", page: 1 };
  const currentUrl = `https://www.bilibili.com/video/${next.bvid}`;
  assert.deepEqual(verifyPage(original, next, "self", currentUrl), next);
  assert.throws(() => verifyPage(original, ref, "self", currentUrl), { code: "SENDER" });
  assert.throws(
    () => verifyPage({ ...original, url: "https://evil.test" }, next, "self", currentUrl),
    { code: "SENDER" },
  );
});

test("apiOriginPattern drops ports so loopback gateways get a valid host permission", () => {
  assert.equal(apiOriginPattern("http://127.0.0.1:3010/v1"), "http://127.0.0.1/*");
  assert.equal(apiOriginPattern("https://api.deepseek.com"), "https://api.deepseek.com/*");
  assert.equal(apiOriginPattern("https://openrouter.ai/api/v1"), "https://openrouter.ai/*");
  assert.throws(() => apiOriginPattern("not a url"), { code: "SETTINGS" });
});

test("compactRecord drops redundant duplicates and expandRecord rebuilds the full shape", async () => {
  const ctx = await context();
  const record = {
    key: "k1",
    version: 1,
    video: {
      bvid: "BV1pFUDBKE8X",
      page: 1,
      cid: 34253507696,
      duration: 100,
      title: "T",
      part: "P1",
    },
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
    usage: null,
    elapsedMs: 5,
  };
  const compact = compactRecord(record);
  // Dropped: the duplicated labels block, embedded evidence cue bodies, and version.
  assert.equal(compact.v, 2);
  assert.equal(compact.labels, undefined);
  assert.equal(compact.version, undefined);
  assert.equal(compact.bp, "BV1pFUDBKE8X:p1");
  assert.equal(compact.segments[0].evidence, undefined);
  assert.deepEqual(compact.segments[0].evidence_ids, [2, 3]);
  assert.equal(compact.segments[0].start, 10);
  const back = expandRecord(compact);
  assert.equal(back.version, 1);
  assert.equal(back.video_key, ctx.video_key);
  assert.equal(back.labels.summary, "S");
  assert.equal(back.summary, "S");
  assert.equal(back.segments[0].reason, "R");
  assert.deepEqual(back.segments[0].evidence, []);
  assert.deepEqual(back.labels.segments[0].evidence_ids, [2, 3]);
  // Legacy (v1) rows pass through expandRecord untouched.
  assert.equal(expandRecord({ v: 1, key: "legacy" }).key, "legacy");
});
