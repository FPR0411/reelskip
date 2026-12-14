import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { validateLabels } from "../../extension/lib/core.js";
import { intervalDiff } from "../data.js";

const playerFile = new URL("../../extension/player-core.js", import.meta.url);
const sandbox = {};
vm.runInNewContext(readFileSync(playerFile, "utf8"), sandbox);
const threshold = 0.9;

// Synthetic seconds, not training data. Pairs intentionally share cue timing but differ in truth.
const gap = [
  [10, 16],
  [24, 30],
];
const sparse = [
  [10, 12],
  [16, 18],
  [23, 25],
];
const cases = [
  {
    id: "island",
    timeline: gap,
    ads: [
      [10, 16],
      [24, 30],
    ],
  },
  { id: "gap-body", timeline: gap, ads: [] },
  { id: "gap-ad", timeline: gap, ads: [[10, 30]] },
  { id: "sparse-body", timeline: sparse, ads: [] },
  { id: "sparse-ad", timeline: sparse, ads: [[10, 25]] },
  {
    id: "mixed",
    timeline: [...sparse, [40, 50]],
    predictions: [
      [1, 3],
      [4, 4, 0.9],
    ],
    ads: [[40, 50]],
  },
  { id: "manual", timeline: gap, ads: [[10, 30]], manual: true },
  {
    id: "short",
    timeline: [
      [10, 12],
      [16, 18],
      [22, 24],
    ],
    ads: [[10, 24]],
  },
  {
    id: "half-covered",
    timeline: [
      [10, 12],
      [16, 20],
      [24, 26],
    ],
    ads: [[10, 26]],
  },
  {
    id: "below-gap",
    timeline: [
      [10, 16],
      [23.99, 30],
    ],
    ads: [[10, 30]],
  },
  {
    id: "dense-body",
    timeline: [
      [10, 15],
      [15, 20],
    ],
    ads: [],
  },
  { id: "low", timeline: [[10, 20]], ads: [[10, 20]], predictions: [[1, 1, 0.89]] },
  {
    id: "half-video",
    duration: 80,
    timeline: [
      [10, 30],
      [50, 70],
    ],
    predictions: [
      [1, 1],
      [2, 2, 0.7],
    ],
    ads: [[10, 30]],
  },
  { id: "clean", timeline: [[10, 20]], predictions: [], ads: [] },
];

// Freeze the v0.1.7 decision independently so unrelated player regressions remain visible.
function legacy(record, segment, minimum) {
  return (
    segment.confidence >= minimum &&
    record.segments.reduce((sum, item) => sum + item.end - item.start, 0) <
      record.video.duration * 0.5
  );
}

export function replay({
  timeline,
  ads,
  duration = 120,
  predictions = [[1, timeline.length]],
  manual = false,
}) {
  const video = { duration };
  const cues = timeline.map(([from, to]) => ({ from, to }));
  const binding = { video_key: "synthetic", transcript_sha256: "0".repeat(64) };
  const { segments } = validateLabels(
    { ...binding, video, cues },
    {
      ...binding,
      summary: "",
      segments: predictions.map(([start_id, end_id, confidence = 0.95]) => ({
        start_id,
        end_id,
        confidence,
        brand: "synthetic",
        reason: "fixture",
        evidence_ids: [start_id],
      })),
    },
  );
  if (manual) {
    for (const segment of segments) {
      segment.manual = true;
    }
  }
  const reference = ads.map(([start, end]) => ({ start, end }));
  function score(automatic) {
    const skipped = segments.filter((segment) =>
      automatic({ video, segments }, segment, threshold),
    );
    const diff = intervalDiff(skipped, reference);
    return {
      skips: skipped.length,
      bodySkipSeconds: diff.onlyFirstSeconds,
      adMissSeconds: diff.onlySecondSeconds,
    };
  }
  return {
    reasons: segments.map((segment) => segment.reviewReason || "-"),
    old: score(legacy),
    current: score(sandbox.ReelSkipPlayer.automatic),
  };
}

export function compare() {
  const rows = cases.map((item) => ({ id: item.id, ...replay(item) }));
  function totals(key) {
    const total = { skips: 0, bodySkipSeconds: 0, adMissSeconds: 0 };
    for (const row of rows) {
      for (const field of Object.keys(total)) {
        total[field] += row[key][field];
      }
    }
    return total;
  }
  return { dataset: "synthetic", threshold, old: totals("old"), current: totals("current"), rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(compare(), null, 2));
}
