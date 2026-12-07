import { DEFAULT_SETTINGS, SETTINGS_VERSION, DEFAULT_API_BASE_URL } from "./lib/constants.js";
import {
  AppError,
  apiOriginPattern,
  assert,
  fromUrl,
  pageRouteFromUrl,
  safeError,
  validateSettings,
  publicRecord,
  migrateSharedSettings,
  sharedOrigin,
} from "./lib/core.js";
import { BilibiliClient } from "./lib/bilibili.js";
import { LocalDB } from "./lib/db.js";
import { DeepSeekClient, SharedClient, isLoopbackBase } from "./lib/providers.js";
import { AnalysisService } from "./lib/service.js";
import { OffscreenAsr } from "./lib/offscreen-asr.js";
import { publicSettings, trustedUI, verifyPageRoute, verifyPageSource } from "./lib/messaging.js";

const db = new LocalDB();
let asr;
const subscribers = new Map();
const routeCache = new Map();
let settingsWrite = Promise.resolve();
function serializeSettings(task) {
  const pending = settingsWrite.then(task);
  settingsWrite = pending.catch(() => {});
  return pending;
}
const ready = (async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  const saved = await chrome.storage.local.get([
    "settings",
    "settingsVersion",
    "sharedTokenOrigin",
  ]);
  if (saved.settingsVersion !== SETTINGS_VERSION) {
    await chrome.storage.local.set({
      settings: migrateSharedSettings(saved.settings || {}, saved.settingsVersion || 0),
      settingsVersion: SETTINGS_VERSION,
      sharedTokenOrigin: saved.sharedTokenOrigin || saved.settings?.sharedBaseUrl || "",
    });
  }
  await db.open();
  await db.recoverJobs();
  // Clean up cached subtitle/transcript bodies older than the user's retention window.
  // Markers in `records` are never pruned; only the bulky raw transcripts are.
  try {
    const { settings } = await chrome.storage.local.get(["settings"]);
    await db.pruneTranscripts(
      validateSettings(settings || DEFAULT_SETTINGS).transcriptRetentionDays,
    );
  } catch {
    // Cleanup is best-effort; never block startup on it.
  }
  // Rewrite markers saved before the compact v2 format so the size saving also
  // applies to existing installs, not just to newly analysed videos.
  try {
    await db.compactStoredRecords();
  } catch {
    // Migration is best-effort; the old rows still work, they are only larger.
  }
  // Drop failed receipts left behind by a host the user has since replaced, so the
  // pending-upload counter reflects only rows that can still be delivered.
  try {
    const { settings } = await chrome.storage.local.get(["settings"]);
    await db.pruneOutbox(
      sharedOrigin(validateSettings(settings || DEFAULT_SETTINGS).sharedBaseUrl),
    );
  } catch {
    // Pruning is best-effort; stale rows are harmless beyond the inflated counter.
  }
  // Drain records analysed while upload was off, while the shared host was
  // unreachable, or under a host the user has since replaced. Startup is the only
  // moment guaranteed to run for a long-lived install, so the sweep cannot depend
  // on a settings edge alone. syncPending() holds its own serial lock and returns
  // early when both upload switches are off, so this stays cheap on every wake.
  service.syncPending({ automatic: true }).catch(() => {});
})();
async function fullSettings() {
  const data = await chrome.storage.local.get([
    "settings",
    "deepseekKey",
    "sharedToken",
    "sharedTokenOrigin",
  ]);
  const settings = validateSettings(data.settings || DEFAULT_SETTINGS);
  return {
    ...settings,
    apiKey: data.deepseekKey || "",
    sharedToken: data.sharedTokenOrigin === settings.sharedBaseUrl ? data.sharedToken || "" : "",
  };
}
const bili = new BilibiliClient();
const service = new AnalysisService({
  db,
  bili,
  model: new DeepSeekClient(),
  asr: {
    transcribe(...args) {
      asr ||= new OffscreenAsr();
      return asr.transcribe(...args);
    },
  },
  settings: fullSettings,
  shared: new SharedClient(fetch, (origin) => chrome.permissions.contains({ origins: [origin] })),
  notify(route, payload) {
    for (const tabId of subscribers.get(route) || []) {
      chrome.tabs
        .sendMessage(tabId, { type: "REELSKIP_PROGRESS", route, ...payload })
        .catch(() => {});
    }
  },
});
async function resolvePageRoute(tabId, url, route) {
  if (route.kind === "video") {
    return { bvid: route.bvid, page: route.page, route: route.route };
  }
  const cached = routeCache.get(tabId);
  if (cached?.url === url && Date.now() - cached.resolvedAt < 60000) {
    return { ...cached.identity };
  }
  const resolved = await bili.resolvePageRoute(route);
  const current = await chrome.tabs.get(tabId);
  const actual = pageRouteFromUrl(current.url || "");
  assert(
    actual?.kind === route.kind && actual.route === route.route,
    "SENDER",
    "视频页面已经切换，请等待新页面就绪。",
  );
  const identity = { ...resolved, route: route.route };
  routeCache.set(tabId, { url, identity, resolvedAt: Date.now() });
  return identity;
}
async function pageIdentity(sender, input) {
  verifyPageSource(sender, chrome.runtime.id);
  const current = await chrome.tabs.get(sender.tab.id);
  const route = verifyPageRoute(sender, input, chrome.runtime.id, current.url);
  const requested = await resolvePageRoute(sender.tab.id, current.url, route);
  const routeKey = service.route(requested);
  for (const [key, tabs] of subscribers) {
    tabs.delete(sender.tab.id);
    if (!tabs.size) {
      subscribers.delete(key);
    }
  }
  if (!subscribers.has(routeKey)) {
    subscribers.set(routeKey, new Set());
  }
  subscribers.get(routeKey).add(sender.tab.id);
  return requested;
}
async function broadcastSettings() {
  const settings = publicSettings(await fullSettings());
  for (const pattern of [
    "https://www.bilibili.com/video/*",
    "https://www.bilibili.com/list/*",
    "https://www.bilibili.com/bangumi/play/*",
  ]) {
    for (const tab of await chrome.tabs.query({ url: pattern })) {
      chrome.tabs.sendMessage(tab.id, { type: "REELSKIP_SETTINGS", settings }).catch(() => {});
    }
  }
}
async function handle(message, sender) {
  await ready;
  assert(message && typeof message.type === "string", "MESSAGE", "请求格式异常。");
  const ui = trustedUI(sender, chrome.runtime);
  if (message.type === "GET_SETTINGS") {
    assert(ui, "SENDER", "设置仅供扩展页面读取。");
    return publicSettings(await fullSettings());
  }
  if (message.type === "OPEN_OPTIONS") {
    assert(
      ui ||
        (sender.id === chrome.runtime.id && sender.frameId === 0 && pageRouteFromUrl(sender.url)),
      "SENDER",
      "请求来源异常。",
    );
    await chrome.runtime.openOptionsPage();
    return {};
  }
  if (message.type === "SAVE_SETTINGS") {
    assert(ui, "SENDER", "设置仅供扩展页面修改。");
    const current = await fullSettings();
    const settings = validateSettings({ ...current, ...message.settings });
    if (settings.sharedRead || settings.sharedUpload) {
      assert(
        await chrome.permissions.contains({ origins: [`${settings.sharedBaseUrl}/*`] }),
        "SHARED_PERMISSION",
        "请先为共享域名授权。",
      );
    }
    // Custom OpenAI-compatible providers need a host permission for their own origin.
    // The default DeepSeek endpoint and loopback gateways are covered by manifest
    // host_permissions (Chrome match patterns ignore ports, so http://127.0.0.1/*
    // already covers :3010), so they never block saving.
    const apiPattern = apiOriginPattern(settings.apiBaseUrl);
    const loopback = isLoopbackBase(settings.apiBaseUrl);
    if (!loopback && apiPattern !== apiOriginPattern(DEFAULT_API_BASE_URL)) {
      assert(
        await chrome.permissions.contains({ origins: [apiPattern] }),
        "API_PERMISSION",
        "请先为所选 AI 服务域名授权。",
      );
    }
    const changes = { settings };
    for (const [field, incoming] of [
      ["deepseekKey", message.apiKey],
      ["sharedToken", message.sharedToken],
    ]) {
      if (incoming !== undefined && incoming !== "") {
        assert(
          typeof incoming === "string" &&
            incoming.length >= 8 &&
            incoming.length <= 2048 &&
            !/\s/.test(incoming),
          "KEY",
          "密钥格式异常。",
        );
        changes[field] = incoming;
        if (field === "sharedToken") {
          changes.sharedTokenOrigin = settings.sharedBaseUrl;
        }
      }
    }
    if (message.clearKey === true) {
      changes.deepseekKey = "";
    }
    if (message.clearSharedToken === true) {
      changes.sharedToken = "";
      changes.sharedTokenOrigin = "";
    }
    await chrome.storage.local.set(changes);
    await broadcastSettings();
    // Turning the upload switches on should also drain records analysed while they
    // were off. Detached on purpose: the settings page must not wait for a slow
    // sweep, and syncPending() coalesces with the sweep a finished analysis starts.
    const openedUpload =
      (!current.sharedUpload && settings.sharedUpload) ||
      (!current.autoUpload && settings.autoUpload);
    if (openedUpload && settings.sharedUpload && settings.autoUpload) {
      void service.syncPending({ automatic: true }).catch(() => {});
    }
    return publicSettings(await fullSettings());
  }
  if (message.type === "GET_CACHE") {
    assert(ui, "SENDER", "缓存管理仅供扩展页面读取。");
    const records = (await db.all("records"))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((row) => publicRecord(row));
    return { records, stats: await db.stats(), events: (await db.all("events")).slice(-30) };
  }
  if (message.type === "DELETE_RECORD" || message.type === "CLEAR_CACHE") {
    assert(ui, "SENDER", "缓存管理仅供扩展页面操作。");
    if (message.type === "CLEAR_CACHE") {
      await db.clearRecords();
    } else {
      assert(
        typeof message.key === "string" && message.key.length < 500,
        "CACHE",
        "缓存标识异常。",
      );
      await db.remove("records", message.key);
    }
    return {};
  }
  if (message.type === "GET_ACTIVE") {
    assert(ui, "SENDER", "请求来源异常。");
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const route = pageRouteFromUrl(tab?.url || "");
    const video = route ? await resolvePageRoute(tab.id, tab.url, route) : fromUrl(tab?.url || "");
    return {
      tabId: tab?.id,
      video,
      settings: publicSettings(await fullSettings()),
      stats: await db.stats(),
    };
  }
  if (message.type === "GET_PAGE_STATE") {
    const ref = await pageIdentity(sender, message.video);
    assert(
      message.preferShared === undefined || typeof message.preferShared === "boolean",
      "MESSAGE",
      "线上读取参数异常。",
    );
    assert(
      message.transcribeForCache === undefined || typeof message.transcribeForCache === "boolean",
      "MESSAGE",
      "缓存转写参数异常。",
    );
    try {
      return {
        ...(await service.prepare(ref, {
          preferShared: message.preferShared === true,
          transcribeForCache: message.transcribeForCache === true,
        })),
        settings: publicSettings(await fullSettings()),
      };
    } catch (error) {
      // Keep configured-key/consent state visible even when subtitle loading fails.
      return {
        record: null,
        cueCount: 0,
        error: safeError(error),
        settings: publicSettings(await fullSettings()),
      };
    }
  }
  if (message.type === "PREFETCH_CACHE") {
    await pageIdentity(sender, message.video);
    assert(
      pageRouteFromUrl((await chrome.tabs.get(sender.tab.id)).url || "")?.kind === "list",
      "SENDER",
      "批量预取仅允许从播放列表页面发起。",
    );
    assert(
      Array.isArray(message.videos) &&
        message.videos.length > 0 &&
        message.videos.length <= 10 &&
        message.videos.every(
          (video) =>
            video &&
            Object.keys(video).length === 2 &&
            typeof video.bvid === "string" &&
            Number.isSafeInteger(video.page),
        ),
      "MESSAGE",
      "批量预取列表异常。",
    );
    return service.prefetchByVideo(message.videos);
  }
  if (message.type === "ANALYZE") {
    const ref = await pageIdentity(sender, message.video);
    assert(
      typeof message.force === "boolean" && typeof message.automatic === "boolean",
      "MESSAGE",
      "分析参数异常。",
    );
    return {
      ...(await service.analyze(ref, { force: message.force, automatic: message.automatic })),
      settings: publicSettings(await fullSettings()),
    };
  }
  if (message.type === "SET_AUTO_SKIP") {
    await pageIdentity(sender, message.video);
    assert(typeof message.enabled === "boolean", "SETTINGS", "开关状态异常。");
    const settings = validateSettings({ ...(await fullSettings()), autoSkip: message.enabled });
    await chrome.storage.local.set({ settings });
    await broadcastSettings();
    return publicSettings(await fullSettings());
  }
  if (message.type === "REPORT_ERROR") {
    const ref = await pageIdentity(sender, message.video);
    const row = await db.get("records", message.key);
    assert(
      row &&
        row.video.bvid === ref.bvid &&
        row.video.page === ref.page &&
        ["shared", "shared-cache"].includes(row.source),
      "CACHE",
      "请先读取要报告的共享标记。",
    );
    return {
      ...(await service.reportError(ref, message.key)),
      settings: publicSettings(await fullSettings()),
    };
  }
  if (message.type === "UPLOAD") {
    if (!ui) {
      const ref = await pageIdentity(sender, message.video);
      const row = await db.get("records", message.key);
      assert(
        row && row.video.bvid === ref.bvid && row.video.page === ref.page,
        "CACHE",
        "上传记录与页面不匹配。",
      );
    }
    return service.upload(message.key);
  }
  if (message.type === "UPDATE_RECORD") {
    // Manual correction from the player panel: same page-identity + record
    // ownership checks as upload, then persist the edited segments locally.
    const ref = await pageIdentity(sender, message.video);
    const row = await db.get("records", message.key);
    assert(
      row && row.video.bvid === ref.bvid && row.video.page === ref.page,
      "CACHE",
      "修正记录与页面不匹配。",
    );
    assert(Array.isArray(message.segments), "MESSAGE", "修正数据格式异常。");
    const result = await service.editRecord(message.key, {
      segments: message.segments,
      summary: message.summary,
    });
    const settings = await fullSettings();
    const record = result.record;
    return {
      video: record.video,
      video_key: record.video_key,
      transcript_sha256: record.transcript_sha256,
      cueCount: record.cueCount,
      record,
      notice: `已保存 ${record.segments.length} 个手动修正的广告区间。`,
      settings: publicSettings(settings),
    };
  }
  if (message.type === "TRANSCRIPT") {
    // Transcript inspection/export: read-only access to the cached subtitle/ASR cues
    // for the current page. Page identity is verified exactly like analysis requests.
    const ref = await pageIdentity(sender, message.video);
    const data = await service.transcript(ref);
    return data
      ? { video: data.video, source: data.source, cues: data.cues }
      : { video: ref, source: "", cues: [] };
  }
  throw new AppError("MESSAGE", "请求类型异常。");
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type?.startsWith("ASR_")) {
    return false;
  }
  const result = ["SAVE_SETTINGS", "SET_AUTO_SKIP"].includes(message?.type)
    ? serializeSettings(() => handle(message, sender))
    : handle(message, sender);
  result.then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: safeError(error) }),
  );
  return true;
});
chrome.tabs.onRemoved.addListener((tabId) => {
  routeCache.delete(tabId);
  for (const set of subscribers.values()) {
    set.delete(tabId);
  }
});
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    ready.then(() => chrome.runtime.openOptionsPage()).catch(() => {});
  }
});
