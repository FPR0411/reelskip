import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../extension/export.js", import.meta.url), "utf8");
function load() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.ReelSkipExport;
}

const cues = [
  { from: 0, to: 5, content: "大家好，今天聊点别的" },
  { from: 5.5, to: 12.25, content: "下面由商家赞助，点击下方链接" },
  { from: 13, to: 20, content: "回到正题" },
];
const segments = [{ start: 5, end: 13, brand: "测试品牌", confidence: 0.97, reason: "购买引导" }];

test("stamp produces SRT timestamps with millisecond precision", () => {
  const X = load();
  assert.equal(X.stamp(0), "00:00:00,000");
  assert.equal(X.stamp(5.5), "00:00:05,500");
  assert.equal(X.stamp(3725.25), "01:02:05,250");
});

test("cuesToSrt numbers cues, formats ranges and flags ad lines", () => {
  const X = load();
  const srt = X.cuesToSrt(cues, segments);
  assert.match(srt, /^1\r?\n00:00:00,000 --> 00:00:05,000\r?\n大家好/);
  assert.match(srt, /【广告】下面由商家赞助/);
  // third cue must not be flagged
  assert.match(srt, /00:00:13,000 --> 00:00:20,000\r?\n回到正题/);
});

test("cuesToText renders bracketed stamps and ad prefixes", () => {
  const X = load();
  const text = X.cuesToText(cues, segments);
  assert.match(text, /\[00:00\] 大家好/);
  assert.match(text, /\[00:05\] 【广告】下面由商家赞助/);
});

test("segmentsToCsv emits a header and escapes commas and quotes", () => {
  const X = load();
  const csv = X.segmentsToCsv([
    { start: 5, end: 13, brand: 'A,B "C"', confidence: 0.97, reason: "购买, 引导" },
  ]);
  const lines = csv.split(/\r?\n/);
  assert.match(lines[0], /序号,开始/);
  assert.match(csv, /"A,B ""C"""/);
  assert.match(csv, /"购买, 引导"/);
});

test("buildExport assembles a portable snapshot with optional transcript", () => {
  const X = load();
  const record = {
    video: { bvid: "BV1abc", page: 1, title: "标题", duration: 100 },
    model: "hy4flash-free",
    topic: "科技评测",
    summary: "识别到 1 段广告（程序汇总）。",
    segments,
  };
  const doc = X.buildExport(record, { cues, now: 1700000000000 });
  assert.equal(doc.generator, "ReelSkip");
  assert.equal(doc.model, "hy4flash-free");
  assert.equal(doc.topic, "科技评测");
  assert.equal(doc.segments.length, 1);
  assert.equal(doc.segments[0].brand, "测试品牌");
  assert.equal(doc.transcript.length, 3);
  assert.equal(doc.exported_at, new Date(1700000000000).toISOString());
});

test("buildExport rejects an empty record with a stable error code", () => {
  const X = load();
  assert.throws(
    () => X.buildExport(null),
    (error) => error.code === "EXPORT",
  );
});
