import assert from "node:assert/strict";
import { test } from "node:test";
import * as bench from "../experiments/offline-skip-review.mjs";

test("one merged prediction crosses an eight-second body island", () => {
  const result = bench.replay({
    timeline: [
      [10, 16],
      [24, 30],
    ],
    ads: [
      [10, 16],
      [24, 30],
    ],
  });
  assert.deepEqual(result.old, { skips: 1, bodySkipSeconds: 8, adMissSeconds: 0 });
  assert.deepEqual(result.current, { skips: 0, bodySkipSeconds: 0, adMissSeconds: 12 });
  assert.deepEqual(result.reasons, ["gap"]);
});

test("only one of two candidates is suppressed when it is sparse", () => {
  const result = bench.replay({
    timeline: [
      [10, 12],
      [16, 18],
      [23, 25],
      [40, 50],
    ],
    predictions: [
      [1, 3],
      [4, 4, 0.9],
    ],
    ads: [[40, 50]],
  });
  assert.deepEqual(result.reasons, ["sparse", "-"]);
  assert.deepEqual(result.old, { skips: 2, bodySkipSeconds: 15, adMissSeconds: 0 });
  assert.deepEqual(result.current, { skips: 1, bodySkipSeconds: 0, adMissSeconds: 0 });
});

test("fixed synthetic report includes both costs and unchanged controls", () => {
  const report = bench.compare();
  assert.equal(report.rows.length, 14);
  assert.deepEqual(report.old, { skips: 12, bodySkipSeconds: 68, adMissSeconds: 30 });
  assert.deepEqual(report.current, { skips: 6, bodySkipSeconds: 10, adMissSeconds: 77 });
  const changed = report.rows.filter((row) => row.old.skips !== row.current.skips);
  assert.deepEqual(
    changed.map((row) => row.id),
    ["island", "gap-body", "gap-ad", "sparse-body", "sparse-ad", "mixed"],
  );
});
