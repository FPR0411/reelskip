// Deterministic DOM/unit harness. Real Chrome E2E is tracked separately.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { flush, deferred, ref } from "./fixtures.js";

const playerSource = readFileSync(
  new URL("../../extension/player-core.js", import.meta.url),
  "utf8",
);
const contentSource = readFileSync(new URL("../../extension/content.js", import.meta.url), "utf8");
const controllerSource = readFileSync(
  new URL("../../extension/content-controller.js", import.meta.url),
  "utf8",
);
const timelineSource = readFileSync(
  new URL("../../extension/timeline.js", import.meta.url),
  "utf8",
);
const sample = () => ({
  key: "sample-key",
  createdAt: 1,
  source: "local-cache",
  cueCount: 4,
  model: "deepseek-flash",
  elapsedMs: 100,
  video: { ...ref, cid: 1, duration: 100 },
  segments: [{ start: 10, end: 20, confidence: 0.98, brand: "测试", reason: "测试赞助" }],
});

function fixture({
  record = sample(),
  settings: initialSettings = {},
  subtitleSource = "bilibili:ai-zh",
  handler,
  anchors: initialAnchors = [],
  url = `https://www.bilibili.com/video/${ref.bvid}/`,
} = {}) {
  const elements = [];
  const requests = [];
  const listeners = new Set();
  let tick;
  let now = 1000;
  let settings = {
    hasKey: true,
    consent: true,
    autoSkip: false,
    autoAnalyze: false,
    confidenceThreshold: 0.9,
    ...initialSettings,
  };
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.style = {};
      this.dataset = {};
      this.events = new Map();
      this.classList = { add() {}, toggle() {} };
      this.textContent = "";
      elements.push(this);
    }
    append(...nodes) {
      for (const node of nodes) {
        this.children.push(node);
        node.parent = this;
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    attachShadow() {
      this.shadowRoot = new Element("shadow");
      return this.shadowRoot;
    }
    addEventListener(name, callback) {
      if (!this.events.has(name)) {
        this.events.set(name, new Set());
      }
      this.events.get(name).add(callback);
    }
    removeEventListener(name, callback) {
      this.events.get(name)?.delete(callback);
    }
    emit(name, event = {}) {
      for (const callback of this.events.get(name) || []) {
        callback(event);
      }
    }
    click(isTrusted = true) {
      if (!this.disabled) {
        this.emit("click", { isTrusted });
      }
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
    }
    getBoundingClientRect() {
      return { width: 640, height: 360 };
    }
    closest() {
      return null;
    }
    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((node) => node !== this);
      }
    }
  }
  const video = new Element("video");
  Object.assign(video, {
    duration: 100,
    readyState: 4,
    currentSrc: "media-a",
    currentTime: 12,
    paused: false,
    seeking: false,
  });
  const body = new Element("body");
  const document = new Element("document");
  const location = { href: url };
  let anchors = initialAnchors;
  Object.assign(document, {
    body,
    visibilityState: "visible",
    createElement: (tag) => new Element(tag),
    querySelectorAll: (selector) =>
      selector === "video" ? [video] : selector === 'a[href*="/video/BV"]' ? anchors : [],
  });
  const chrome = {
    runtime: {
      id: "extension",
      getURL: (path) => `chrome-extension://extension/${path}`,
      onMessage: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
      async sendMessage(message) {
        requests.push(message);
        if (handler) {
          const result = await handler(message);
          if (result !== undefined) {
            return result;
          }
        }
        if (message.type === "SET_AUTO_SKIP") {
          settings = { ...settings, autoSkip: message.enabled };
          return { ok: true, data: settings };
        }
        return { ok: true, data: { record, cueCount: 4, subtitleSource, settings } };
      },
    },
  };
  const sandbox = {
    // Playback-only harness; full drawer mounting is exercised in player-panel.test.js.
    ReelSkipPlayerPanel: () => ({ destroy() {} }),
    window: { addEventListener() {} },
    document,
    location,
    chrome,
    URL,
    AbortController,
    Date: { now: () => now },
    setTimeout,
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(playerSource, sandbox);
  vm.runInContext(timelineSource, sandbox);
  const markerCalls = [];
  // Observe the controller's selected subset; timeline DOM layout is tested separately.
  const nativeSync = sandbox.ReelSkipTimeline.prototype.sync;
  sandbox.ReelSkipTimeline.prototype.sync = function (...args) {
    markerCalls.push(args);
    return nativeSync.apply(this, args);
  };
  vm.runInContext(controllerSource, sandbox);
  vm.runInContext(contentSource, sandbox);
  const control = (
    data,
    sender = { id: chrome.runtime.id, url: chrome.runtime.getURL("popup.html") },
  ) => {
    let response;
    for (const listener of listeners) {
      listener({ type: "REELSKIP_CONTROL", ...data }, sender, (value) => {
        response = value;
      });
    }
    return response;
  };
  const snapshot = () => control({ action: "state" }).data;
  // Named command helpers keep the playback regressions readable. The actual popup
  // DOM and trusted-click handlers have their own UI integration tests.
  const commandButton = (label) => {
    const state = snapshot();
    const setup = !state.settings.hasKey || !state.settings.consent;
    const actions = {
      [setup
        ? state.settings.sharedRead
          ? state.asrRequired
            ? "转写并查询共享缓存"
            : "查询共享缓存"
          : "读取本地缓存"
        : state.record
          ? "重新分析（再次计费）"
          : "分析当前视频"]: ["analyze", state.busy],
      读取缓存: ["refresh", state.busy],
      读取线上缓存: ["online", state.busy || !state.settings.sharedRead],
      [state.settings.autoSkip ? "自动跳过：开" : "开启自动跳过"]: ["toggle", state.busy],
      跳过当前广告: ["skip", !state.player.canSkip],
      撤销跳过: ["undo", !state.player.canUndo],
      "试听第 1 段边界": ["preview", !state.player.ready],
      "跳至第 1 段结束": ["jump", !state.player.ready],
    };
    const command = actions[label];
    if (!command) {
      return undefined;
    }
    return {
      disabled: command[1],
      click(trusted = true) {
        if (!command[1]) {
          control(
            {
              action: command[0],
              route: state.video.route,
              recordToken: state.recordToken,
              index: 0,
            },
            trusted ? undefined : { id: "web-page" },
          );
        }
      },
    };
  };
  return {
    video,
    document,
    location,
    requests,
    sandbox,
    control,
    transcript: (route) =>
      new Promise((resolve) => {
        for (const listener of listeners) {
          listener(
            { type: "REELSKIP_CONTROL", action: "transcript", route },
            { id: chrome.runtime.id, url: chrome.runtime.getURL("popup.html") },
            resolve,
          );
        }
      }),
    snapshot,
    markerCalls,
    setAnchors: (value) => {
      anchors = value;
    },
    host: elements.find((e) => e.id === "reelskip-extension-root"),
    button: commandButton,
    tick: (advance = 1000) => {
      now += advance;
      tick();
    },
    setRecord: (value) => {
      record = value;
    },
    externalSeek(time) {
      video.currentTime = time;
      video.seeking = true;
      video.emit("seeking");
      video.seeking = false;
      video.emit("seeked");
    },
    finishInternalSeek() {
      video.seeking = true;
      video.emit("seeking");
      video.seeking = false;
      video.emit("seeked");
    },
    broadcast(data) {
      for (const listener of listeners) {
        listener(data, { id: chrome.runtime.id }, () => {});
      }
    },
  };
}
async function ready(options) {
  const f = fixture(options);
  await flush();
  f.tick();
  return f;
}

test("playlist cache prefetch waits for cards, batches at most ten, and ignores unchanged polls", async () => {
  const url = `https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=202`;
  const f = await ready({ url });
  assert.equal(f.requests.filter((message) => message.type === "PREFETCH_CACHE").length, 0);
  f.setAnchors(
    Array.from({ length: 12 }, (_, index) => ({
      href: `https://www.bilibili.com/video/BV${String(index + 1).padStart(10, "0")}/`,
    })),
  );
  f.tick();
  await flush();
  const first = f.requests.filter((message) => message.type === "PREFETCH_CACHE");
  assert.equal(first.length, 1);
  assert.equal(first[0].videos.length, 10);
  f.tick();
  await flush();
  let batches = f.requests.filter((message) => message.type === "PREFETCH_CACHE");
  assert.equal(batches.length, 2);
  assert.equal(batches[1].videos.length, 2);
  f.tick();
  await flush();
  assert.equal(f.requests.filter((message) => message.type === "PREFETCH_CACHE").length, 2);
  f.setAnchors([
    ...Array.from({ length: 12 }, (_, index) => ({
      href: `https://www.bilibili.com/video/BV${String(index + 1).padStart(10, "0")}/`,
    })),
    { href: `https://www.bilibili.com/video/BV0000000020/` },
    { href: `https://www.bilibili.com/video/BV0000000021/` },
  ]);
  f.tick();
  await flush();
  batches = f.requests.filter((message) => message.type === "PREFETCH_CACHE");
  assert.equal(batches.length, 3);
  assert.deepEqual(
    Array.from(batches[2].videos, ({ bvid }) => bvid),
    ["BV0000000020", "BV0000000021"],
  );
});

test("player route parser tracks list oid and concrete bangumi episode navigation", () => {
  const player = fixture().sandbox.ReelSkipPlayer;
  const list = player.parse(`https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=202`);
  assert.equal(list.kind, "list");
  assert.equal(list.bvid, ref.bvid);
  assert.equal(list.oid, 202);
  assert.equal(list.route, `list:${ref.bvid}:202`);
  const episode = player.parse("https://www.bilibili.com/bangumi/play/ep987654");
  assert.equal(episode.kind, "bangumi");
  assert.equal(episode.episodeId, 987654);
  assert.equal(episode.route, "bangumi:ep987654");
  assert.equal(player.parse("https://www.bilibili.com/bangumi/play/ss123"), null);
});

test("resolved bangumi playback keeps its route token and adopts the verified BV/page", async () => {
  const episodeUrl = "https://www.bilibili.com/bangumi/play/ep987654";
  const record = sample();
  const resolvedVideo = {
    ...ref,
    cid: 34253507696,
    duration: 100,
    title: "测试视频",
    part: "P1",
  };
  const f = fixture({
    record,
    url: episodeUrl,
    handler: async (message) => {
      if (message.type === "GET_PAGE_STATE") {
        return {
          ok: true,
          data: {
            video: resolvedVideo,
            record,
            cueCount: 4,
            subtitleSource: "bilibili:ai-zh",
          },
        };
      }
    },
  });
  await flush();
  const current = f.snapshot().video;
  assert.equal(current.kind, "bangumi");
  assert.equal(current.route, "bangumi:ep987654");
  assert.equal(current.episodeId, 987654);
  assert.equal(current.bvid, ref.bvid);
  assert.equal(current.page, 1);
  assert.equal(f.sandbox.ReelSkipPlayer.parse(episodeUrl).route, current.route);
});

test("settings readiness waits for a settings payload and survives video route changes", async () => {
  const pending = deferred();
  const f = fixture({ handler: () => pending.promise });
  assert.equal(f.snapshot().settingsReady, false);
  f.broadcast({
    type: "REELSKIP_PROGRESS",
    route: f.snapshot().video.route,
    message: "测试进度",
  });
  assert.equal(f.snapshot().settingsReady, false);
  pending.resolve({ ok: true, data: { cueCount: 0 } });
  await flush();
  assert.equal(f.snapshot().settingsReady, false);
  f.broadcast({ type: "REELSKIP_SETTINGS", settings: { autoSkip: true, autoAnalyze: true } });
  assert.equal(f.snapshot().settingsReady, true);
  assert.equal(f.snapshot().settings.autoSkip, true);
  f.location.href += "?p=2";
  f.tick();
  assert.equal(f.snapshot().settingsReady, true);
  assert.equal(f.snapshot().settings.autoSkip, true);
});

test("hidden controller exposes the selected subtitle language without adding a page panel", async () => {
  for (const record of [null, sample()]) {
    const f = await ready({ record, subtitleSource: "bilibili:en" });
    assert.equal(f.host.dataset.subtitleSource, "bilibili:en");
    assert.equal(f.host.hidden, true);
    assert.equal(f.host.children.length, 0);
    assert.equal(f.snapshot().subtitleSource, "bilibili:en");
    const labels = f.sandbox.ReelSkipPlayer;
    assert.equal(labels.subtitleLabel("bilibili:ai-zh"), "字幕：中文（AI · ai-zh）");
    assert.equal(labels.subtitleLabel("bilibili:ja"), "字幕：日文（ja）");
    assert.equal(labels.subtitleLabel("bilibili:fr"), "字幕：fr（fr）");
    assert.equal(labels.subtitleLabel(undefined), "");
    f.location.href = "https://www.bilibili.com/video/BV1pFUDBKE8Y/";
    f.tick();
    assert.equal(f.host.dataset.subtitleSource, "", "route change clears the previous language");
  }
});

test("explicit online cache button passes refresh intent and honors the shared-read switch", async () => {
  const f = await ready({ settings: { sharedRead: true } });
  f.button("读取线上缓存").click();
  await flush();
  assert.equal(f.requests.at(-1).type, "GET_PAGE_STATE");
  assert.equal(f.requests.at(-1).preferShared, true);
  const g = await ready({ settings: { sharedRead: false } });
  assert.equal(g.button("读取线上缓存").disabled, true);
});

test("extension preview -> opt-in -> auto skip -> undo -> cache refresh preserves undo", async () => {
  const f = await ready();
  assert.equal(f.video.currentTime, 12);
  f.button("试听第 1 段边界").click();
  assert.equal(f.video.currentTime, 8);
  f.video.currentTime = 12;
  f.button("开启自动跳过").click();
  await flush();
  assert.equal(f.video.currentTime, 20.05);
  assert.equal(f.host.dataset.lastJump, "12.000:20.050");
  f.button("撤销跳过").click();
  assert.equal(f.video.currentTime, 12);
  f.tick();
  assert.equal(f.video.currentTime, 12);
  f.button("读取缓存").click();
  await flush();
  f.tick();
  assert.equal(f.video.currentTime, 12, "same record refresh keeps ignored segments");
  assert.equal(f.host.dataset.lastAction, "undo");
});
for (const reviewReason of ["gap", "sparse"]) {
  test(`legacy ${reviewReason} flags do not prevent automatic skips on playback or seek`, async () => {
    const record = sample();
    Object.assign(record.segments[0], { reviewReason, confidence: 0.9 });
    const settings = { autoSkip: true, confidenceThreshold: 0.9 };
    const f = await ready({ record, settings });
    assert.equal(f.video.currentTime, 20.05);
    f.video.currentTime = 12;
    f.video.emit("seeking");
    f.video.emit("seeked");
    assert.equal(f.video.currentTime, 20.05);
    const low = await ready({ record, settings: { ...settings, confidenceThreshold: 0.91 } });
    assert.equal(low.video.currentTime, 12);
    assert.match(low.snapshot().message, /评分未达/);
    low.button("跳过当前广告").click();
    assert.equal(low.video.currentTime, 20.05);
    record.segments.push({ start: 30, end: 70, confidence: 1, brand: "second" });
    const half = await ready({ record, settings });
    assert.equal(half.video.currentTime, 12);
    assert.match(half.snapshot().message, /全片一半/);
  });
}

test("manual corrections still respect the user threshold", async () => {
  const record = sample();
  Object.assign(record.segments[0], { manual: true, reviewReason: "gap", confidence: 0.95 });
  const f = await ready({ record, settings: { autoSkip: true } });
  assert.equal(f.video.currentTime, 20.05);
  const g = await ready({ record, settings: { autoSkip: true, confidenceThreshold: 0.96 } });
  assert.equal(g.video.currentTime, 12);
});

test("automatic player honors pause, seeking, confidence and extreme coverage", async () => {
  const f = await ready();
  f.video.paused = true;
  f.button("开启自动跳过").click();
  await flush();
  assert.equal(f.video.currentTime, 12);
  f.video.paused = false;
  f.video.seeking = true;
  f.tick();
  assert.equal(f.video.currentTime, 12);
  f.video.seeking = false;
  f.tick();
  assert.equal(f.video.currentTime, 20.05);
  const low = sample();
  low.segments[0].confidence = 0.7;
  const l = await ready({ record: low, settings: { autoSkip: true } });
  assert.equal(l.video.currentTime, 12);
  const high = sample();
  high.segments[0].end = 90;
  const h = await ready({ record: high, settings: { autoSkip: true } });
  assert.equal(h.video.currentTime, 12);
});

test("timeline draws every detected segment regardless of threshold, minus preview suppression and short exemption", async () => {
  const record = sample();
  record.segments.push({ start: 30, end: 40, confidence: 0.8, brand: "低评分" });
  const f = await ready({ record });
  // All segments (high and low confidence) are drawn so users see every mark.
  assert.deepEqual(
    Array.from(f.markerCalls.at(-1)[2], (row) => row.start),
    [10, 30],
  );
  assert.equal(f.snapshot().record.segments.length, 2);
  f.broadcast({
    type: "REELSKIP_SETTINGS",
    settings: { ...f.snapshot().settings, confidenceThreshold: 0.99 },
  });
  // Raising the auto-skip threshold does not hide marks; only colour/auto-skip changes.
  assert.equal(f.markerCalls.at(-1)[2].length, 2);
  f.broadcast({
    type: "REELSKIP_SETTINGS",
    settings: { ...f.snapshot().settings, confidenceThreshold: 0.9 },
  });
  assert.equal(f.markerCalls.at(-1)[2].length, 2);
  // Previewing a segment suppresses only that segment's mark.
  f.button("试听第 1 段边界").click();
  assert.deepEqual(
    Array.from(f.markerCalls.at(-1)[2], (row) => row.start),
    [30],
  );
  const protectedRecord = sample();
  protectedRecord.segments[0].end = 60;
  const protectedPage = await ready({ record: protectedRecord });
  // Coverage protection gates auto-skip, not visibility: the mark stays but no jump.
  assert.equal(protectedPage.markerCalls.at(-1)[2].length, 1);
  const exempt = await ready({ settings: { shortVideoExempt: true, shortVideoMinutes: 2 } });
  assert.equal(exempt.markerCalls.at(-1)[2].length, 0);
});
test("untrusted popup commands cannot seek or send analysis", async () => {
  const f = await ready();
  const count = f.requests.length;
  f.button("跳过当前广告").click(false);
  f.button("重新分析（再次计费）").click(false);
  await flush();
  assert.equal(f.video.currentTime, 12);
  assert.equal(f.requests.length, count);
});
test("SPA route change clears prior record and stale async response is discarded", async () => {
  const gate = deferred();
  let calls = 0;
  const f = fixture({
    handler: async (m) => {
      if (m.type !== "GET_PAGE_STATE") {
        return;
      }
      calls++;
      if (calls === 1) {
        return gate.promise;
      }
      return { ok: true, data: { record: null, cueCount: 0, settings: { autoSkip: true } } };
    },
  });
  f.location.href = "https://www.bilibili.com/video/BV1pFUDBKE8Y/";
  f.tick();
  await flush();
  gate.resolve({
    ok: true,
    data: { record: sample(), settings: { autoSkip: true, confidenceThreshold: 0.9 } },
  });
  await flush();
  f.tick();
  assert.equal(f.video.currentTime, 12);
  assert.equal(f.host.dataset.cacheSource, "");
  assert.equal(f.host.dataset.video, "BV1pFUDBKE8Y:p1");
  f.location.href = "https://www.bilibili.com/";
  f.tick();
  assert.equal(f.host.hidden, true);
  assert.equal(f.snapshot().video, null);
});

test("popup bridge validates origin, route, record identity and segment index", async () => {
  const f = await ready();
  const state = f.snapshot();
  const valid = {
    action: "preview",
    route: state.video.route,
    recordToken: state.recordToken,
    index: 0,
  };
  assert.equal(
    f.control(valid, { id: "extension", url: "https://www.bilibili.com/" }).error.code,
    "SENDER",
  );
  assert.equal(f.control({ ...valid, route: "another-video" }).error.code, "SENDER");
  assert.equal(f.control({ ...valid, recordToken: "old-record" }).error.code, "CACHE");
  assert.equal(f.control({ ...valid, index: -1 }).error.code, "MESSAGE");
  assert.equal(f.video.currentTime, 12);
  assert.equal(f.control(valid).ok, true);
  assert.equal(f.video.currentTime, 8);
});

test("popup polling reuses page state and an accepted analysis outlives its popup", async () => {
  const gate = deferred();
  const f = await ready({
    handler: (message) => (message.type === "ANALYZE" ? gate.promise : undefined),
  });
  const before = f.requests.length;
  for (let index = 0; index < 10; index++) {
    f.snapshot();
  }
  assert.equal(f.requests.length, before);
  const state = f.snapshot();
  const accepted = f.control({
    action: "analyze",
    route: state.video.route,
    recordToken: state.recordToken,
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.data.analyzing, true);
  // Stop sending popup messages; the content-script task still owns the model response.
  gate.resolve({
    ok: true,
    data: { record: sample(), settings: state.settings, notice: "已自动上传线上缓存。" },
  });
  await flush();
  assert.equal(f.host.dataset.state, "ready");
  assert.equal(f.snapshot().notice, "已自动上传线上缓存。");
});

test("manual upload retry replaces the previous automatic-upload warning", async () => {
  const f = await ready({
    handler: async (message) => {
      if (message.type === "GET_PAGE_STATE") {
        return {
          ok: true,
          data: {
            record: sample(),
            warning: "自动上传暂未完成",
            settings: { sharedUpload: true, autoSkip: false },
          },
        };
      }
      if (message.type === "UPLOAD") {
        return { ok: true, data: { status: "accepted" } };
      }
    },
  });
  const state = f.snapshot();
  assert.equal(state.warning, "自动上传暂未完成");
  assert.equal(
    f.control({ action: "upload", route: state.video.route, recordToken: state.recordToken }).ok,
    true,
  );
  await flush();
  assert.equal(f.snapshot().warning, "");
  assert.equal(f.snapshot().stage, "ready");
});
test("same media source during SPA transition holds auto seek until new media loads", async () => {
  const f = await ready();
  const next = sample();
  next.video.bvid = "BV1pFUDBKE8Y";
  next.key = "second";
  f.setRecord(next);
  f.location.href = "https://www.bilibili.com/video/BV1pFUDBKE8Y/";
  f.tick();
  await flush();
  f.button("开启自动跳过").click();
  await flush();
  f.tick();
  assert.equal(f.video.currentTime, 12);
  f.video.currentSrc = "media-b";
  f.video.emit("loadedmetadata");
  f.tick();
  assert.equal(f.video.currentTime, 20.05);
});
test("metadata arriving before the SPA polling tick is associated with the new route", async () => {
  const f = await ready({ settings: { autoSkip: true } });
  f.finishInternalSeek();
  const next = sample();
  next.video.bvid = "BV1WhE1zeEWH";
  next.key = "next";
  f.setRecord(next);
  f.location.href = "https://www.bilibili.com/video/BV1WhE1zeEWH/";
  f.video.currentSrc = "media-b";
  f.video.currentTime = 12;
  f.video.emit("loadedmetadata");
  f.tick();
  await flush();
  f.tick();
  assert.equal(f.host.dataset.video, "BV1WhE1zeEWH:p1");
  assert.equal(f.video.currentTime, 20.05);
});
test("duration mismatch and exclusive segment end prevent accidental seek", async () => {
  const record = sample();
  record.video.duration = 200;
  const f = await ready({ record, settings: { autoSkip: true } });
  assert.equal(f.video.currentTime, 12);
  const g = await ready();
  g.video.currentTime = 20;
  g.button("开启自动跳过").click();
  await flush();
  g.tick();
  assert.equal(g.video.currentTime, 20);
});
test("automatic analysis runs once per route only in visible opted-in pages", async () => {
  const f = fixture({ record: null, settings: { autoAnalyze: true } });
  f.document.visibilityState = "hidden";
  await flush();
  f.tick();
  assert.equal(f.requests.filter((r) => r.type === "ANALYZE").length, 0);
  f.document.visibilityState = "visible";
  f.document.emit("visibilitychange");
  await flush();
  f.tick();
  assert.equal(f.requests.filter((r) => r.type === "ANALYZE").length, 1);
  assert.equal(f.requests.find((r) => r.type === "ANALYZE").automatic, true);
});

test("automatic analysis waits for manual confirmation when subtitle payload exceeds 120k", async () => {
  const settings = { autoAnalyze: true, hasKey: true, consent: true };
  const f = await ready({
    record: null,
    settings,
    handler: async (request) =>
      request.type === "GET_PAGE_STATE"
        ? {
            ok: true,
            data: {
              record: null,
              cueCount: 500,
              transcriptCharacters: 120001,
              video: { ...ref, duration: 1200 },
              settings,
            },
          }
        : undefined,
  });
  f.tick();
  await flush();
  assert.equal(f.requests.filter((request) => request.type === "ANALYZE").length, 0);
});
test("video page proactively asks once before costly analysis, even with automatic analysis off", async () => {
  for (const [duration, transcriptCharacters, accept] of [
    [2400, 120001, false],
    [2401, 100, true],
    [2401, 120001, false],
    [2400, 120000, false],
  ]) {
    const settings = { autoAnalyze: false, hasKey: true, consent: true };
    const f = await ready({
      record: null,
      handler: async (request) =>
        request.type === "GET_PAGE_STATE"
          ? {
              ok: true,
              data: {
                record: null,
                cueCount: 20,
                video: { ...ref, duration },
                transcriptCharacters,
                settings,
              },
            }
          : undefined,
    });
    const dialogs = () => f.document.body.children.filter((node) => node.tag === "dialog");
    if (duration === 2400 && transcriptCharacters === 120000) {
      assert.equal(dialogs().length, 0);
      continue;
    }
    assert.equal(dialogs().length, 1);
    const dialog = dialogs()[0];
    assert.ok(dialog.open);
    assert.match(dialog.children.map((node) => node.textContent).join(" "), /Token.*费用/s);
    const choice = dialog.children.find(
      (node) => node.textContent === (accept ? "开始识别" : "暂不识别"),
    );
    choice.click(false);
    assert.equal(f.requests.filter((r) => r.type === "ANALYZE").length, 0);
    choice.click();
    await flush();
    f.tick();
    assert.equal(dialogs().length, 0);
    const analyses = f.requests.filter((r) => r.type === "ANALYZE");
    assert.equal(analyses.length, Number(accept));
    if (accept) {
      assert.equal(analyses[0].automatic, false);
    }
  }
});

test("a long unsubtitled video asks before ASR; switching to a cached part dismisses the old question", async () => {
  const settings = { hasKey: true, consent: true, asrEnabled: true, autoAnalyze: true };
  const f = await ready({
    handler: async ({ type, video }) =>
      type === "GET_PAGE_STATE"
        ? {
            ok: true,
            data: {
              settings,
              video: { ...video, duration: 2500 },
              asrRequired: video.page === 1,
              cueCount: 0,
              record: video.page === 1 ? null : sample(),
            },
          }
        : undefined,
  });
  const dialogs = () => f.document.body.children.filter((node) => node.tag === "dialog");
  const old = dialogs()[0];
  assert.match(old.children[1].textContent, /本地转写/);
  const proceed = old.children.at(-1);
  f.location.href += "?p=2";
  f.tick();
  await flush();
  assert.equal(dialogs().length, 0);
  proceed.click();
  assert.equal(f.requests.filter((r) => r.type === "ANALYZE" || r.transcribeForCache).length, 0);
});

test("keyless primary action refreshes shared markers and cached markers still auto-skip", async () => {
  const f = await ready({
    settings: { hasKey: false, consent: false, sharedRead: true, autoSkip: true },
  });
  assert.equal(f.video.currentTime, 20.05);
  f.button("查询共享缓存").click();
  await flush();
  assert.equal(f.requests.at(-1).type, "GET_PAGE_STATE");
  assert.equal(f.requests.at(-1).preferShared, true);
  assert.equal(
    f.requests.some((request) => ["ANALYZE", "OPEN_OPTIONS"].includes(request.type)),
    false,
  );
});

test("keyless ASR is explicitly requested by the cache action and stays dormant during page polling", async () => {
  const settings = {
    hasKey: false,
    consent: false,
    sharedRead: true,
    asrEnabled: true,
    autoAnalyze: true,
  };
  const f = await ready({
    record: null,
    settings,
    handler: async (request) =>
      request.type === "GET_PAGE_STATE"
        ? { ok: true, data: { record: null, cueCount: 0, asrRequired: true, settings } }
        : undefined,
  });
  f.tick();
  assert.equal(f.requests.filter((request) => request.transcribeForCache).length, 0);
  f.button("转写并查询共享缓存").click();
  await flush();
  assert.equal(f.requests.at(-1).type, "GET_PAGE_STATE");
  assert.equal(f.requests.at(-1).transcribeForCache, true);
  assert.equal(
    f.requests.some((request) => ["ANALYZE", "OPEN_OPTIONS"].includes(request.type)),
    false,
  );
});
test("new result version resets suppression and permits applying the updated marker", async () => {
  const f = await ready();
  f.button("开启自动跳过").click();
  await flush();
  f.button("撤销跳过").click();
  const updated = sample();
  updated.createdAt = 2;
  f.setRecord(updated);
  f.button("读取缓存").click();
  await flush();
  f.tick();
  assert.equal(f.video.currentTime, 20.05);
});
test("subtitle error preserves public key status and remains a visible error", async () => {
  const f = await ready({
    handler: async (message) =>
      message.type === "GET_PAGE_STATE"
        ? {
            ok: true,
            data: {
              record: null,
              cueCount: 0,
              error: { code: "BILI_NETWORK", message: "视频元数据接口连接失败" },
              settings: {
                hasKey: true,
                consent: true,
                autoSkip: false,
                autoAnalyze: true,
                confidenceThreshold: 0.9,
              },
            },
          }
        : undefined,
  });
  assert.equal(f.host.dataset.state, "error");
  assert.equal(f.host.dataset.errorCode, "BILI_NETWORK");
  assert.ok(f.button("分析当前视频"));
  assert.equal(f.button("设置 Key 与授权"), undefined);
  assert.equal(f.requests.filter((r) => r.type === "ANALYZE").length, 0);
  assert.equal(f.button("跳过当前广告").disabled, true);
});
test("clicking back into an already-skipped ad skips again", async () => {
  const f = await ready({ settings: { autoSkip: true } });
  assert.equal(f.video.currentTime, 20.05);
  f.finishInternalSeek();
  f.externalSeek(13);
  assert.equal(f.video.currentTime, 20.05);
  f.finishInternalSeek();
  f.button("撤销跳过").click();
  f.finishInternalSeek();
  f.tick();
  assert.equal(f.video.currentTime, 13);
  f.externalSeek(14);
  assert.equal(f.video.currentTime, 20.05);
});

test("playback snapshots identify automatic skips, repeated seeks and manual actions", async () => {
  const f = await ready({ settings: { autoSkip: true } });
  const first = f.snapshot().player.lastSkip;
  assert.equal(first.automatic, true);
  assert.equal(first.seconds, 8);
  assert.equal(first.route, f.snapshot().video.route);
  first.seconds = 999;
  assert.equal(f.snapshot().player.lastSkip.seconds, 8, "observers receive a copy");
  f.finishInternalSeek();
  f.video.paused = true;
  f.externalSeek(14);
  const second = f.snapshot().player.lastSkip;
  assert.ok(second.id > first.id);
  assert.equal(second.automatic, true);
  assert.equal(second.seconds, 6);
  f.finishInternalSeek();
  f.button("撤销跳过").click();
  f.finishInternalSeek();
  assert.equal(f.snapshot().player.lastSkip, null);
  f.button("跳至第 1 段结束").click();
  assert.equal(f.snapshot().player.lastSkip.automatic, false);
  f.location.href = "https://www.bilibili.com/video/BV1pFUDBKE8Y/";
  f.tick();
  assert.equal(f.snapshot().player.lastSkip, null);
});
test("explicit seek skips while paused and preserves the paused state", async () => {
  const f = fixture({ settings: { autoSkip: true } });
  f.video.paused = true;
  await flush();
  f.tick();
  assert.equal(f.video.currentTime, 12);
  f.externalSeek(14);
  assert.equal(f.video.currentTime, 20.05);
  assert.equal(f.video.paused, true);
  f.finishInternalSeek();
  f.button("撤销跳过").click();
  f.finishInternalSeek();
  f.tick();
  assert.equal(f.video.currentTime, 14);
  assert.equal(f.video.paused, true);
});
test("external seeking respects disabled auto mode and low-confidence safeguards", async () => {
  const f = await ready();
  f.externalSeek(14);
  assert.equal(f.video.currentTime, 14);
  const low = sample();
  low.segments[0].confidence = 0.7;
  const g = await ready({ record: low, settings: { autoSkip: true } });
  g.externalSeek(14);
  assert.equal(g.video.currentTime, 14);
});
test("seeking through intermediate drag positions waits for the settled seek", async () => {
  const f = fixture({ settings: { autoSkip: true } });
  f.video.paused = true;
  await flush();
  f.tick();
  f.video.currentTime = 11;
  f.video.seeking = true;
  f.video.emit("seeking");
  for (const time of [12, 15, 18]) {
    f.video.currentTime = time;
    f.tick();
    assert.equal(f.video.currentTime, time);
  }
  f.video.seeking = false;
  f.video.emit("seeked");
  assert.equal(f.video.currentTime, 20.05);
});
test("preview and slow internal undo retain suppression until an external seek", async () => {
  const f = await ready({ settings: { autoSkip: true } });
  f.finishInternalSeek();
  f.button("试听第 1 段边界").click();
  f.finishInternalSeek();
  f.video.currentTime = 12;
  f.tick();
  assert.equal(f.video.currentTime, 12);
  f.externalSeek(14);
  f.finishInternalSeek();
  f.button("撤销跳过").click();
  f.video.seeking = true;
  f.tick(10000);
  f.video.emit("seeking");
  f.video.seeking = false;
  f.video.emit("seeked");
  f.tick();
  assert.equal(f.video.currentTime, 14);
});
test("SPA identity propagation retries are bounded and recover a transient sender mismatch", async () => {
  let calls = 0;
  const f = fixture({
    handler: async (message) => {
      if (message.type === "GET_PAGE_STATE" && ++calls <= 2) {
        return { ok: false, error: { code: "SENDER", message: "正在切换" } };
      }
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  f.tick();
  assert.equal(calls, 3);
  assert.equal(f.host.dataset.state, "ready");
  let failures = 0;
  const g = fixture({
    handler: async (message) => {
      if (message.type === "GET_PAGE_STATE") {
        failures++;
        return { ok: false, error: { code: "SENDER", message: "错误来源" } };
      }
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 700));
  g.tick();
  assert.equal(failures, 3);
  assert.equal(g.host.dataset.state, "error");
});

test("late auto-skip toggle failures stay on their original part", async () => {
  const gate = deferred();
  const f = await ready({
    handler: async (m) => (m.type === "SET_AUTO_SKIP" ? gate.promise : undefined),
  });
  f.button("开启自动跳过").click();
  const second = sample();
  second.video.page = 2;
  f.setRecord(second);
  f.location.href += "?p=2";
  f.tick();
  await flush();
  gate.resolve({ ok: false, error: { code: "SENDER", message: "old part failure" } });
  await flush();
  assert.equal(f.snapshot().video.page, 2);
  assert.equal(f.snapshot().stage, "ready");
  assert.notEqual(f.host.dataset.errorCode, "SENDER");
});

for (const mode of ["before-poll", "return-to-part", "wrong-cid", "unchanged"]) {
  test(`pending transcript stays bound to its video: ${mode}`, async () => {
    const gate = deferred();
    const f = await ready({
      handler: async (m) => {
        if (m.type === "TRANSCRIPT") {
          return gate.promise;
        }
        if (m.type === "GET_PAGE_STATE") {
          return { ok: true, data: { video: { ...m.video, cid: 42 }, record: sample() } };
        }
      },
    });
    const pending = f.transcript(f.snapshot().video.route);
    const original = f.location.href;
    if (mode === "before-poll" || mode === "return-to-part") {
      f.location.href += "?p=2";
    }
    if (mode === "return-to-part") {
      f.tick();
      f.location.href = original;
      f.tick();
    }
    gate.resolve({
      ok: true,
      data: { video: { ...ref, cid: mode === "wrong-cid" ? 43 : 42 }, cues: [] },
    });
    const result = await pending;
    if (mode === "unchanged") {
      assert.equal(result.ok, true);
    } else {
      assert.equal(result.error?.code, "SENDER");
    }
  });
}
