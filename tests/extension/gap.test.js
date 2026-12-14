import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, validateLabels } from "../../extension/lib/core.js";
import { AnalysisService } from "../../extension/lib/service.js";
import { SharedClient } from "../../extension/lib/providers.js";
import { database, defaults, labels, ref, video } from "./fixtures.js";

async function fixture(ranges) {
  const ctx = await normalize(
    video,
    ranges.map(([from, to]) => ({ from, to, content: "字幕" })),
  );
  const raw = labels(ctx);
  Object.assign(raw.segments[0], { start_id: 1, end_id: ranges.length, evidence_ids: [1] });
  return { ctx, raw };
}

for (const [name, ranges] of [
  [
    "exact 8 second gap",
    [
      [0, 1.1],
      [9.1, 10],
      [16, 17],
    ],
  ],
  [
    "just below 8 seconds",
    [
      [0, 1],
      [8.999, 10],
    ],
  ],
  [
    "nested cue cannot create a false gap",
    [
      [0, 10],
      [1, 2],
      [11, 12],
    ],
  ],
  [
    "15 second sparse union despite overlap",
    [
      [0, 4],
      [1, 4],
      [8, 9],
      [13, 15],
    ],
  ],
  [
    "50 percent union",
    [
      [0, 4],
      [8, 9.5],
      [13, 15],
    ],
  ],
  [
    "short sparse segment",
    [
      [0, 1],
      [7, 8],
      [14, 14.999],
    ],
  ],
]) {
  test(`subtitle layout does not block: ${name}`, async () => {
    const { ctx, raw } = await fixture(ranges);
    const result = validateLabels(ctx, raw);
    assert.equal(result.segments[0].reviewReason, undefined);
    assert.equal(result.segments[0].end, Math.max(...ranges.map(([, end]) => end)));
    assert.equal(Object.hasOwn(raw.segments[0], "reviewReason"), false);
  });
}

for (const sharedRead of [false, true]) {
  test(`no subtitle restriction on ${sharedRead ? "exact shared" : "model"} and local reads without changing labels`, async () => {
    const { ctx, raw } = await fixture([
      [1, 2],
      [10, 11],
    ]);
    const db = database();
    const service = new AnalysisService({
      db,
      bili: { load: async () => ctx },
      settings: async () => ({ ...defaults, sharedRead }),
      model: { analyze: async () => ({ labels: raw }) },
      shared: { lookup: async () => raw },
    });
    const first = sharedRead ? await service.prepare(ref) : await service.analyze(ref);
    assert.equal(first.record.segments[0].reviewReason, undefined);
    const row = await db.get("records", first.record.key);
    assert.deepEqual(row.labels, raw);
    const cached = await service.prepare(ref);
    assert.equal(cached.record.source, "local-cache");
    assert.equal(cached.record.segments[0].reviewReason, undefined);
    const fresh = new AnalysisService({
      db,
      settings: async () => ({ ...defaults, sharedRead }),
      bili: { load: async () => ctx },
    });
    assert.equal((await fresh.prepare(ref)).record.segments[0].reviewReason, undefined);
  });
}

test("local review leaves submission hashes and the wire schema unchanged", async () => {
  const { ctx, raw } = await fixture([
    [1, 2],
    [10, 11],
  ]);
  const client = new SharedClient();
  const record = new AnalysisService({ db: database() }).makeRecord(ctx, raw);
  record.segments[0].reviewReason = "gap";
  const candidate = await client.candidate(record);
  delete record.segments[0].reviewReason;
  const baseline = await client.candidate(record);
  assert.deepEqual(candidate.payload, baseline.payload);
  assert.equal(candidate.id, baseline.id);
  raw.segments[0].reviewReason = "sparse";
  assert.throws(() => validateLabels(ctx, raw), { code: "OUTPUT" });
});

test("saved transcript never adds restrictions to shared rows", async () => {
  const { ctx, raw } = await fixture([
    [0, 1],
    [10, 12],
  ]);
  const db = database();
  const service = new AnalysisService({ db });
  const record = service.makeRecord(ctx, raw, { source: "shared" });
  delete record.segments[0].reviewReason;
  await db.put("records", record);
  const route = service.route(ref);
  await db.put("contexts", { route, context: { ...ctx, transcript_sha256: "other" } });
  assert.equal((await service.localByVideo(ref)).record.segments[0].reviewReason, undefined);
  await db.put("contexts", { route, context: ctx });
  assert.equal((await service.localByVideo(ref)).record.segments[0].reviewReason, undefined);
});

test("manual corrections and BV-only server results do not inherit review flags", async () => {
  const { ctx, raw } = await fixture([
    [0, 1],
    [10, 12],
  ]);
  const service = new AnalysisService({
    db: database(),
    settings: async () => ({ ...defaults, sharedRead: true }),
    shared: {},
  });
  const record = service.makeRecord(ctx, raw);
  const fast = await service.sharedByVideo(ref, { video, segments: record.segments });
  assert.equal(fast.record.segments[0].reviewReason, undefined);
  await service.db.put("records", record);
  const edited = await service.editRecord(record.key, { segments: record.segments });
  assert.equal(edited.record.segments[0].reviewReason, undefined);
  assert.equal((await service.findRecord(ctx)).record.segments[0].reviewReason, undefined);
});
