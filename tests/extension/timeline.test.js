import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../extension/timeline.js", import.meta.url), "utf8");
function fixture() {
  class Element {
    constructor() {
      this.style = { position: "" };
      this.dataset = {};
      this.children = [];
      this.isConnected = true;
      this.handlers = new Map();
    }
    append(node) {
      this.children.push(node);
      node.parent = this;
    }
    addEventListener(type, handler) {
      this.handlers.set(type, handler);
    }
    replaceChildren() {
      for (const child of this.children) {
        child.isConnected = false;
      }
      this.children = [];
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    remove() {
      this.isConnected = false;
      if (this.parent) {
        this.parent.children = this.parent.children.filter((child) => child !== this);
      }
    }
  }
  const main = new Element();
  const mini = new Element();
  let targets = [main, mini];
  const player = { querySelectorAll: () => targets };
  const video = { closest: () => player };
  const document = { createElement: () => new Element() };
  const sandbox = {
    document,
    getComputedStyle: (node) => ({ position: node.style.position || "static" }),
  };
  vm.createContext(sandbox);
  vm.runInContext(
    readFileSync(new URL("../../extension/player-core.js", import.meta.url), "utf8"),
    sandbox,
  );
  vm.runInContext(source, sandbox);
  const timeline = new sandbox.ReelSkipTimeline(document);
  const record = {
    key: "one",
    createdAt: 1,
    video: { duration: 100 },
    segments: [{ start: 10, end: 20, brand: "测试" }],
  };
  return {
    main,
    mini,
    video,
    document,
    sandbox,
    timeline,
    record,
    replaceMain() {
      targets = [new Element(), mini];
      return targets[0];
    },
  };
}
test("native main and mini timeline layers use exact percentages and click-through styling", () => {
  const f = fixture();
  f.timeline.sync(f.record, f.video);
  for (const wrap of [f.main, f.mini]) {
    const layer = wrap.children[0];
    const marker = layer.children[0];
    assert.equal(layer.className, "reelskip-native-markers");
    assert.match(layer.style.cssText, /pointer-events:none/);
    assert.equal(marker.style.left, "10%");
    assert.equal(marker.style.width, "10%");
    assert.equal(marker.dataset.start, "10");
    assert.equal(marker.dataset.end, "20");
  }
  f.timeline.sync(f.record, f.video);
  assert.equal(f.main.children.length, 1);
});
test("timeline clears stale markers, restores positioning and remounts after player UI replacement", () => {
  const f = fixture();
  f.timeline.sync(f.record, f.video);
  assert.equal(f.main.style.position, "relative");
  const replaced = f.replaceMain();
  f.timeline.sync(f.record, f.video);
  assert.equal(f.main.children.length, 0);
  assert.equal(f.main.style.position, "");
  assert.equal(replaced.children.length, 1);
  f.timeline.sync(null, f.video);
  assert.equal(replaced.children.length, 0);
  assert.equal(f.mini.children.length, 0);
  assert.equal(f.timeline.layers.size, 0);
});
test("updated record rebuilds markers and preserves a site's later positioning change", () => {
  const f = fixture();
  f.timeline.sync(f.record, f.video);
  const next = { ...f.record, createdAt: 2, segments: [{ start: 30, end: 40, brand: "第二段" }] };
  f.timeline.sync(next, f.video);
  assert.equal(f.main.children[0].children[0].style.left, "30%");
  f.main.style.position = "absolute";
  f.timeline.clear();
  assert.equal(f.main.style.position, "absolute");
});

test("visible subset changes rebuild and remove layers without changing record identity", () => {
  const f = fixture();
  const second = { start: 30, end: 40, brand: "第二段" };
  f.record.segments.push(second);
  f.timeline.sync(f.record, f.video, [second]);
  assert.equal(f.main.children[0].children.length, 1);
  assert.equal(f.main.children[0].children[0].dataset.start, "30");
  f.timeline.sync(f.record, f.video, []);
  assert.equal(f.main.children.length, 0);
  f.timeline.sync(f.record, f.video, f.record.segments);
  assert.equal(f.main.children[0].children.length, 2);
});

test("both timelines repaint review markers when only the threshold changes", () => {
  const f = fixture();
  f.record.segments[0].confidence = 0.92;
  f.record.segments.push({ start: 25, end: 44, confidence: 1, reviewReason: "gap" });
  for (const threshold of [0.9, 0.95]) {
    f.timeline.sync(f.record, f.video, f.record.segments, [], threshold);
    for (const wrap of [f.main, f.mini]) {
      const markers = wrap.children[0].children;
      assert.match(markers[0].style.cssText, threshold === 0.9 ? /#f6bd60/ : /#f6a817/);
      assert.match(markers[1].style.cssText, /#f6bd60/);
    }
  }
});

test("marker colour encodes confidence and manual corrections", () => {
  const f = fixture();
  const record = {
    key: "colors",
    createdAt: 1,
    video: { duration: 100 },
    segments: [
      { start: 5, end: 10, brand: "高", confidence: 0.99 },
      { start: 20, end: 25, brand: "边界", confidence: 0.8 },
      { start: 40, end: 45, brand: "人工", confidence: 0.99, manual: true },
    ],
  };
  f.timeline.sync(record, f.video);
  const markers = f.main.children[0].children;
  assert.match(markers[0].style.cssText, /#f6bd60/);
  assert.match(markers[1].style.cssText, /#f6a817/);
  assert.match(markers[2].style.cssText, /#079ed1/);
  assert.equal(markers[2].dataset.manual, "true");
});

test("outline sections draw clickable chapter ticks beside the ad bands", () => {
  const f = fixture();
  const calls = [];
  const timeline = new f.sandbox.ReelSkipTimeline(f.document, {
    onSection: (index) => calls.push(index),
  });
  const record = {
    key: "outline",
    createdAt: 1,
    video: { duration: 200 },
    segments: [{ start: 50, end: 60, brand: "测试" }],
    sections: [
      { start: 0, end: 49, title: "开场", summary: "开场" },
      { start: 60, end: 199, title: "正题", summary: "正题" },
    ],
  };
  timeline.sync(record, f.video);
  const children = f.main.children[0].children;
  assert.equal(children.length, 3);
  const ticks = children.filter((node) => node.className === "reelskip-native-section");
  assert.equal(ticks.length, 2);
  assert.equal(ticks[0].style.left, "0%");
  assert.equal(ticks[1].style.left, "30%");
  assert.equal(ticks[1].dataset.index, "1");
  assert.equal(ticks[1].title, "1:00 正题");
  // The hit area is wider than the 2px line so the tick stays clickable.
  assert.match(ticks[0].style.cssText, /pointer-events:auto/);
  assert.match(ticks[0].children[0].style.cssText, /width:2px/);
  // A synthetic click must be ignored; only a real one may seek.
  ticks[1].handlers.get("click")({ isTrusted: false, stopPropagation() {} });
  assert.deepEqual(calls, []);
  ticks[1].handlers.get("click")({ isTrusted: true, stopPropagation() {} });
  assert.deepEqual(calls, [1]);
  // Section-only records still render: an outline with zero ads keeps its ticks.
  timeline.sync({ ...record, segments: [] }, f.video, []);
  assert.equal(f.main.children[0].children.length, 2);
  timeline.sync(null, f.video);
  assert.equal(f.main.children.length, 0);
});
