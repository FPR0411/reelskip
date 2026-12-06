import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { DEFAULT_SETTINGS } from "../../extension/lib/constants.js";
import { publicSettings } from "../../extension/lib/messaging.js";
import { flush, ref } from "./fixtures.js";

const scripts = await Promise.all(
  [
    "player-core.js",
    "timeline.js",
    "content-controller.js",
    "popup-view.js",
    "player-assets.js",
    "player-panel.js",
    "content.js",
  ].map(async (name) => readFile(new URL(`../../extension/${name}`, import.meta.url), "utf8")),
);

async function fixture(t, { request, analysis = false } = {}) {
  // Entire production Chrome content stack with synthetic runtime transport and media geometry.
  const dom = new JSDOM(
    '<body><div class="bpx-player-container"><video></video><div class="bpx-player-control-bottom-right"></div></div></body>',
    {
      url: `https://www.bilibili.com/video/${ref.bvid}/`,
      runScripts: "outside-only",
      pretendToBeVisual: true,
    },
  );
  t.after(() => {
    dom.window.__reelskipV1?.destroy();
    dom.window.close();
  });
  const { window } = dom;
  const { document } = window;
  // Test-only clock advances media identity settling without wall-clock sleeps.
  let now = 1000;
  window.Date.now = () => now;
  const shadows = new Map();
  const callbacks = new Map();
  const originalShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (options) {
    const root = originalShadow.call(this, options);
    shadows.set(this, root);
    return root;
  };
  const originalAdd = window.EventTarget.prototype.addEventListener;
  window.EventTarget.prototype.addEventListener = function (type, callback, options) {
    if (!callbacks.has(this)) {
      callbacks.set(this, new Map());
    }
    const types = callbacks.get(this);
    if (!types.has(type)) {
      types.set(type, []);
    }
    types.get(type).push(callback);
    return originalAdd.call(this, type, callback, options);
  };
  const timers = new Map();
  let nextTimer = 0;
  window.setInterval = (callback) => {
    const id = ++nextTimer;
    timers.set(id, callback);
    return id;
  };
  window.clearInterval = (id) => timers.delete(id);
  const video = document.querySelector("video");
  video.getBoundingClientRect = () => ({ width: 720, height: 405 });
  for (const [name, value] of Object.entries({
    duration: 100,
    currentTime: 0,
    readyState: 4,
    seeking: false,
    paused: true,
    currentSrc: "synthetic-media",
  })) {
    Object.defineProperty(video, name, { value, writable: true, configurable: true });
  }
  // Test-only transport stub: fixed responses for the messages the content stack sends.
  const settings = publicSettings({
    ...DEFAULT_SETTINGS,
    consent: true,
    autoAnalyze: true,
    apiKey: "test-only-placeholder",
  });
  // Test-only record standing in for a provider result: one 10s ad block at 10-20s.
  const record = {
    key: "record-1",
    createdAt: 1,
    source: "shared",
    summary: "一段合成赞助口播",
    video: { ...ref, cid: 34253507696, duration: 100, title: "合成测试视频", part: "P1" },
    segments: [
      {
        start_id: 2,
        end_id: 3,
        start: 10,
        end: 20,
        brand: "测试品牌",
        confidence: 0.98,
        reason: "赞助声明、优惠与购买引导",
      },
    ],
  };
  const runningJob = { id: "job-1", status: "running", stage: "model" };
  const doneJob = {
    id: "job-1",
    status: "done",
    stage: "done",
    usage: { costCny: 0.0123 },
  };
  let autoSkip = false;
  let pageStateCalls = 0;
  const listeners = new Set();
  const transport = {
    async request(message) {
      switch (message?.type) {
        case "GET_PAGE_STATE":
          pageStateCalls += 1;
          if (!analysis) {
            return { ok: true, data: { cueCount: 0, record: null, settings } };
          }
          // The first read reports the provider job in flight so the panel can
          // track it; later reads drop it, matching a finished, cached result.
          return {
            ok: true,
            data: {
              cueCount: 4,
              record,
              settings,
              ...(pageStateCalls === 1 ? { job: runningJob } : {}),
            },
          };
        case "SET_AUTO_SKIP":
          autoSkip = message.enabled === true;
          return { ok: true, data: { ...settings, autoSkip } };
        case "OPEN_OPTIONS":
          return { ok: true, data: {} };
        default:
          return { ok: true, data: { cueCount: 0, settings } };
      }
    },
    emit(message) {
      for (const listener of listeners) {
        listener(message, { id: "extension" });
      }
    },
  };
  window.chrome = {
    runtime: {
      id: "extension",
      getURL: (path) => `chrome-extension://extension/${path}`,
      sendMessage: (message) => (request ? request(message) : transport.request(message)),
      onMessage: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
    },
  };
  for (const script of scripts) {
    window.eval(script);
  }
  await flush();
  if (analysis) {
    // Test-only provider lifecycle: the job is tracked while running, then
    // reported done with a known cost so the panel can announce the result.
    // The route must match the controller's parsed page identity.
    const route = `${ref.bvid}:p${ref.page}`;
    for (let round = 0; round < 5; round += 1) {
      await flush();
    }
    transport.emit({ type: "REELSKIP_PROGRESS", route, job: runningJob });
    await flush();
    transport.emit({ type: "REELSKIP_PROGRESS", route, job: doneJob });
    await flush();
  }
  const panel = () => shadows.get(document.getElementById("reelskip-extension-panel"));
  const emit = async (element, type, props = {}) => {
    for (const callback of callbacks.get(element)?.get(type) || []) {
      await callback({ isTrusted: true, stopPropagation() {}, preventDefault() {}, ...props });
    }
    await flush();
  };
  return {
    window,
    document,
    panel,
    emit,
    timers,
    tick: () => {
      now += 1000;
      for (const callback of timers.values()) {
        callback();
      }
    },
    transport,
  };
}

test("Chrome panel reports the automatic skip, undo and repeated explicit seeks", async (t) => {
  const f = await fixture(t, { analysis: true });
  await f.emit(f.document.querySelector(".reelskip-player-button"), "click");
  f.tick();
  const video = f.document.querySelector("video");
  video.currentTime = 12;
  video.paused = false;
  await f.emit(f.panel().getElementById("toggle"), "click");
  assert.equal(video.currentTime, 20.05);
  await f.emit(f.panel().getElementById("undo"), "click");
  assert.equal(video.currentTime, 12);
  video.paused = true;
  video.currentTime = 14;
  await f.emit(video, "seeking");
  await f.emit(video, "seeked");
  assert.equal(video.currentTime, 20.05);
  assert.equal(video.paused, true);
});

test("Chrome native entry opens a private right drawer with safe settings navigation and trusted actions", async (t) => {
  const f = await fixture(t);
  const button = f.document.querySelector(".reelskip-player-button");
  assert.ok(button);
  assert.equal(f.panel(), undefined);
  button.click();
  assert.equal(f.panel(), undefined);
  await f.emit(button, "click");
  assert.equal(f.panel().querySelector("[role=dialog]").getAttribute("aria-modal"), null);
  assert.equal(f.document.getElementById("reelskip-extension-panel").shadowRoot, null);
  assert.equal(f.panel().querySelectorAll(".project-links a").length, 1);
  const projectIcons = f.panel().querySelectorAll(".project-links a svg");
  assert.equal(projectIcons.length, 1);
  assert.equal(projectIcons[0].getAttribute("viewBox"), "0 0 24 24");
  assert.doesNotMatch(f.panel().textContent, /test-only-placeholder/);
  const messages = [];
  const request = f.transport.request.bind(f.transport);
  f.transport.request = (message) => {
    messages.push(message);
    return request(message);
  };
  await f.emit(f.panel().getElementById("options"), "click");
  assert.equal(messages.at(-1).type, "OPEN_OPTIONS");
  await f.emit(f.panel(), "keydown", { key: "Escape" });
  assert.equal(f.panel(), undefined);
  assert.equal(button.getAttribute("aria-expanded"), "false");
});

test("player entry matches the native 22px control row without baseline or padding drift", async (t) => {
  const f = await fixture(t);
  const button = f.document.querySelector(".reelskip-player-button");
  const icon = button.querySelector("svg");
  assert.equal(button.style.height, "22px");
  assert.equal(button.style.padding, "0px");
  assert.equal(button.style.boxSizing, "border-box");
  assert.equal(button.style.lineHeight, "0");
  assert.equal(button.style.alignItems, "center");
  assert.equal(button.style.justifyContent, "center");
  assert.equal(icon.style.display, "block");
  assert.equal(icon.style.width, "22px");
  assert.equal(icon.style.height, "22px");
  const controls = f.document.querySelector(".bpx-player-control-bottom-right");
  const native = f.document.createElement("div");
  native.className = "bpx-player-ctrl-quality";
  native.style.lineHeight = "32px";
  native.style.height = "43px";
  controls.append(native);
  f.tick();
  assert.equal(button.style.height, "32px", "follow the native fullscreen line box");
  assert.equal(icon.style.height, "22px");
  native.style.lineHeight = "22px";
  f.tick();
  assert.equal(button.style.height, "22px");
});

test("drawer survives fullscreen and SPA, controls remount once and BFCache restores lifecycle", async (t) => {
  const f = await fixture(t);
  await f.emit(f.document.querySelector(".reelskip-player-button"), "click");
  const player = f.document.querySelector(".bpx-player-container");
  Object.defineProperty(f.document, "fullscreenElement", { value: player, configurable: true });
  f.document.dispatchEvent(new f.window.Event("fullscreenchange"));
  assert.equal(f.document.getElementById("reelskip-extension-panel").parentElement, player);
  Object.defineProperty(f.document, "fullscreenElement", { value: null, configurable: true });
  f.document.dispatchEvent(new f.window.Event("fullscreenchange"));
  assert.equal(
    f.document.getElementById("reelskip-extension-panel").parentElement,
    f.document.body,
  );
  const controls = f.document.querySelector(".bpx-player-control-bottom-right");
  controls.replaceWith(controls.cloneNode(false));
  f.window.history.pushState({}, "", "/video/BV1pFUDBKE8Y/");
  f.tick();
  await flush();
  f.tick();
  await flush();
  assert.equal(f.document.querySelectorAll(".reelskip-player-button").length, 1);
  assert.equal(
    f.document.getElementById("reelskip-extension-root").dataset.video,
    "BV1pFUDBKE8Y:p1",
  );
  f.window.dispatchEvent(new f.window.PageTransitionEvent("pagehide", { persisted: true }));
  assert.equal(f.timers.size, 0);
  assert.equal(f.document.getElementById("reelskip-extension-panel"), null);
  f.window.dispatchEvent(new f.window.PageTransitionEvent("pageshow", { persisted: true }));
  await flush();
  assert.equal(f.document.querySelectorAll(".reelskip-player-button").length, 1);
});
