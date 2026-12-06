import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { DEFAULT_SETTINGS, SETTINGS_VERSION } from "../../extension/lib/constants.js";
import { ref } from "./fixtures.js";
import { pageRouteFromUrl } from "../../extension/lib/core.js";

test("background startup, sender checks and network-error response preserve secret isolation", async () => {
  const original = {
    chrome: globalThis.chrome,
    indexedDB: globalThis.indexedDB,
    fetch: globalThis.fetch,
  };
  const data = {
    settings: {
      ...DEFAULT_SETTINGS,
      consent: true,
    },
    deepseekKey: "private-test-key",
    sharedToken: "private-test-token",
  };
  const access = [];
  const listeners = [];
  let fetchCalls = 0;
  let routeMode = false;
  let metadataGate = null;
  let currentUrl = `https://www.bilibili.com/video/${ref.bvid}`;
  globalThis.indexedDB = new IDBFactory();
  globalThis.fetch = async (url) => {
    fetchCalls++;
    if (routeMode && new URL(url).pathname === "/x/web-interface/view") {
      if (metadataGate) {
        metadataGate.started();
        await metadataGate.promise;
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            bvid: ref.bvid,
            aid: 1,
            title: "测试视频",
            pages: [{ cid: 34253507696, duration: 100, part: "P1" }],
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    throw new TypeError("private-internal-exception");
  };
  globalThis.chrome = {
    runtime: {
      id: "test-extension",
      getURL: (p) => `chrome-extension://test-extension/${p}`,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener() {} },
    },
    storage: {
      local: {
        setAccessLevel: async (v) => access.push(v),
        get: async (keys) => Object.fromEntries(keys.map((k) => [k, data[k]])),
        set: async (v) => Object.assign(data, v),
      },
      session: { setAccessLevel: async (v) => access.push(v) },
    },
    tabs: {
      onRemoved: { addListener() {} },
      query: async () => [],
      get: async (id) => ({ id, url: currentUrl }),
      sendMessage: async () => ({}),
    },
    permissions: { contains: async () => false },
  };
  try {
    await import(`../../extension/background.js?test=${crypto.randomUUID()}`);
    const sender = {
      id: "test-extension",
      frameId: 0,
      tab: { id: 7 },
      url: `https://www.bilibili.com/video/${ref.bvid}`,
    };
    const request = (message, source = sender) =>
      new Promise((resolve) => listeners[0](message, source, resolve));
    const result = await request({ type: "GET_PAGE_STATE", video: ref });
    assert.equal(result.ok, true);
    assert.equal(result.data.error.code, "BILI_NETWORK");
    assert.match(result.data.error.message, /视频元数据接口/);
    assert.equal(result.data.settings.hasKey, true);
    assert.equal(result.data.settings.consent, true);
    assert.equal(JSON.stringify(result).includes("private-"), false);
    assert.deepEqual(access, [
      { accessLevel: "TRUSTED_CONTEXTS" },
      { accessLevel: "TRUSTED_CONTEXTS" },
    ]);
    assert.equal(
      (await request({ type: "SAVE_SETTINGS", settings: { consent: false } })).error.code,
      "SENDER",
    );
    assert.equal((await request({ type: "GET_SETTINGS" })).error.code, "SENDER");
    assert.equal(
      (await request({ type: "GET_PAGE_STATE", video: ref }, { ...sender, frameId: 1 })).error.code,
      "SENDER",
    );
    assert.equal(fetchCalls, 1);
    const ui = { id: "test-extension", url: "chrome-extension://test-extension/options.html" };
    assert.equal(data.settingsVersion, SETTINGS_VERSION);
    assert.equal((await request({ type: "GET_SETTINGS" }, ui)).data.hasSharedToken, true);
    const changedOrigin = await request(
      {
        type: "SAVE_SETTINGS",
        settings: {
          sharedBaseUrl: "https://another.example.com",
          sharedRead: false,
          sharedUpload: false,
        },
      },
      ui,
    );
    assert.equal(changedOrigin.ok, true);
    assert.equal(changedOrigin.data.hasSharedToken, false);
    assert.equal(data.sharedToken, "private-test-token");
    const restoredOrigin = await request(
      {
        type: "SAVE_SETTINGS",
        settings: {
          sharedBaseUrl: DEFAULT_SETTINGS.sharedBaseUrl,
        },
      },
      ui,
    );
    assert.equal(restoredOrigin.data.hasSharedToken, true);
    const cache = await request({ type: "GET_CACHE" }, ui);
    assert.equal(cache.data.stats.apiCalls, 0);
    assert.equal(cache.data.stats.records, 0);
    currentUrl = "https://www.bilibili.com/video/BV1WhE1zeEWH";
    const switched = await request({
      type: "GET_PAGE_STATE",
      video: { bvid: "BV1WhE1zeEWH", page: 1 },
    });
    assert.equal(switched.ok, true);
    assert.equal(switched.data.error.code, "BILI_NETWORK");
    assert.equal((await request({ type: "GET_PAGE_STATE", video: ref })).error.code, "SENDER");
    routeMode = true;
    currentUrl = `https://www.bilibili.com/list/watchlater?bvid=${ref.bvid}&oid=34253507696`;
    const listRoute = pageRouteFromUrl(currentUrl);
    const listState = await request({ type: "GET_PAGE_STATE", video: listRoute });
    assert.equal(listState.ok, true);
    assert.equal(listState.data.error.code, "BILI_NETWORK");
    const callsAfterList = fetchCalls;
    const forgedList = await request({
      type: "GET_PAGE_STATE",
      video: { ...listRoute, bvid: "BV1WhE1zeEWH" },
    });
    assert.equal(forgedList.error.code, "SENDER");
    assert.equal(fetchCalls, callsAfterList);
    let startMetadata;
    let releaseMetadata;
    const metadataStarted = new Promise((resolve) => {
      startMetadata = resolve;
    });
    const metadataResponse = new Promise((resolve) => {
      releaseMetadata = resolve;
    });
    metadataGate = { started: startMetadata, promise: metadataResponse };
    currentUrl = `${currentUrl}&navigation-test=1`;
    const pendingRoute = request({
      type: "GET_PAGE_STATE",
      video: pageRouteFromUrl(currentUrl),
    });
    await metadataStarted;
    currentUrl = `https://www.bilibili.com/video/${ref.bvid}`;
    releaseMetadata();
    const staleRoute = await pendingRoute;
    metadataGate = null;
    assert.equal(staleRoute.error.code, "SENDER");

    const concurrent = await Promise.all([
      request({ type: "SAVE_SETTINGS", settings: { autoSkip: true } }, ui),
      request({ type: "SAVE_SETTINGS", settings: { confidenceThreshold: 0.94 } }, ui),
    ]);
    assert.ok(concurrent.every((response) => response.ok));
    assert.equal(data.settings.autoSkip, true);
    assert.equal(data.settings.confidenceThreshold, 0.94);
    const invalid = await request(
      { type: "SAVE_SETTINGS", settings: { confidenceThreshold: 2 } },
      ui,
    );
    assert.equal(invalid.error.code, "SETTINGS");
    assert.equal(data.settings.confidenceThreshold, 0.94);
    assert.equal(JSON.stringify(invalid).includes("private-"), false);
  } finally {
    Object.assign(globalThis, original);
  }
});
