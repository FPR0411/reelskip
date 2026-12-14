import assert from "node:assert/strict";
import { test } from "node:test";
import { uiFixture } from "./ui-fixture.js";
import { deferred, flush, ref } from "./fixtures.js";

function sample() {
  return {
    video: { ...ref, route: `${ref.bvid}:p1` },
    recordToken: "record:1",
    subtitleSource: "bilibili:en",
    record: {
      video: { ...ref, title: "弹窗测试视频", duration: 100 },
      source: "shared",
      cueCount: 4,
      model: "deepseek-flash",
      elapsedMs: 200,
      segments: [{ start: 10, end: 20, brand: "测试品牌", reason: "测试广告", confidence: 0.98 }],
    },
    settings: {
      hasKey: true,
      consent: true,
      autoSkip: true,
      autoUpload: true,
      sharedUpload: true,
      sharedRead: true,
    },
    player: { ready: true, canSkip: true, canUndo: true },
    message: "1 个广告区间已就绪。",
    metrics: { apiCalls: 1, cacheHits: 2 },
    stage: "ready",
    busy: false,
  };
}
async function setup({ video = ref, handler } = {}) {
  let state = sample();
  const requests = [];
  let options = 0;
  const ui = uiFixture("popup", {
    runtime: {
      sendMessage: async (message) => {
        assert.equal(message.type, "GET_ACTIVE");
        return { ok: true, data: { video, tabId: 7, settings: state.settings } };
      },
      openOptionsPage: async () => {
        options++;
      },
    },
    tabs: {
      sendMessage: async (tabId, message) => {
        assert.equal(tabId, 7);
        requests.push(message);
        if (handler) {
          const response = await handler(message);
          if (response) {
            return response;
          }
        }
        return { ok: true, data: state };
      },
    },
  });
  await flush();
  return {
    ...ui,
    requests,
    setState: (value) => {
      state = value;
    },
    options: () => options,
  };
}

test("marker decisions follow threshold changes without replacing the record", async () => {
  const f = await setup();
  const state = sample();
  const reason = () => f.get("segments").children[0].children[1].textContent;
  state.settings.confidenceThreshold = 0.99;
  f.setState(state);
  await f.poll();
  assert.match(reason(), /仅标记.*0\.99/);
  assert.equal(f.get("meter").children[0].style.background, "#f6a817");
  state.settings.confidenceThreshold = 0.98;
  await f.poll();
  assert.doesNotMatch(reason(), /仅标记/);
  assert.equal(f.get("meter").children[0].style.background, "#f6bd60");
});

test("popup distinguishes insufficient subtitle coverage, long gaps and total duration", async () => {
  const f = await setup();
  const state = sample();
  state.recordToken = "review:1";
  state.record.segments[0].reviewReason = "gap";
  state.record.segments.push({
    ...state.record.segments[0],
    start: 30,
    end: 46,
    reviewReason: "sparse",
  });
  f.setState(state);
  await f.poll();
  const reason = (i) => f.get("segments").children[i].children[1].textContent;
  assert.match(reason(0), /仅标记.*字幕空档/);
  assert.match(reason(1), /仅标记.*字幕覆盖/);
  state.recordToken = "review:2";
  state.record.segments = [{ ...sample().record.segments[0], end: 60 }];
  await f.poll();
  assert.match(reason(0), /仅标记.*一半/);
});

test("empty popup explains the supported Bilibili playback page types", async () => {
  const f = await setup({ video: null });
  assert.match(f.get("video-title").textContent, /视频、播放列表或番剧集数页/);
  assert.match(f.get("status").textContent, /视频、播放列表或番剧集数页/);
});

test("native popup renders markers, language, metrics and all playback/cache actions", async () => {
  const f = await setup();
  assert.equal(f.get("source").textContent, "线上缓存");
  assert.equal(f.get("video-title").textContent, "弹窗测试视频");
  assert.match(f.get("meta").textContent, /字幕：英文（en）/);
  assert.match(f.get("meta").textContent, /模型请求 1 次/);
  assert.equal(f.get("meter").children[0].style.left, "10%");
  assert.match(f.get("upload-status").textContent, /自动上传：开/);
  for (const action of ["analyze", "refresh", "online", "toggle", "skip", "undo", "upload"]) {
    await f.get(action).emit("click");
    await flush();
    assert.equal(f.requests.at(-1).action, action);
    assert.equal(f.requests.at(-1).route, `${ref.bvid}:p1`);
    assert.equal(f.requests.at(-1).recordToken, "record:1");
  }
  for (const button of f.all().filter((el) => el.dataset.segmentAction)) {
    await button.emit("click");
    await flush();
    assert.equal(f.requests.at(-1).action, button.dataset.segmentAction);
    assert.equal(f.requests.at(-1).index, 0);
  }
  await f.get("options").emit("click");
  assert.equal(f.options(), 1);
});

test("keyless popup offers cache lookup and keeps shared-marker playback actions available", async () => {
  const f = await setup();
  const state = sample();
  state.settings.hasKey = false;
  state.settings.consent = false;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("analyze").textContent, "查询共享缓存");
  assert.equal(f.get("skip").disabled, false);
  assert.equal(f.get("toggle").disabled, false);
  assert.match(f.get("meta").textContent, /缓存模式/);
  await f.get("analyze").emit("click");
  await flush();
  assert.equal(f.requests.at(-1).action, "analyze");
  assert.equal(f.options(), 0);
  state.record = null;
  state.recordToken = "";
  state.asrRequired = true;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("analyze").textContent, "转写并查询共享缓存");
  assert.equal(f.get("source").textContent, "缓存模式");
  state.settings.sharedRead = false;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("analyze").textContent, "读取本地缓存");
});

test("popup honors busy/read/upload switches and clears markers when the page changes", async () => {
  const f = await setup();
  const busy = sample();
  busy.busy = true;
  busy.settings.sharedUpload = false;
  busy.settings.sharedRead = false;
  f.setState(busy);
  await f.poll();
  assert.equal(f.get("online").disabled, true);
  assert.equal(f.get("analyze").disabled, true);
  assert.equal(f.get("upload").hidden, true);
  assert.ok(
    f
      .all()
      .filter((el) => el.dataset.segmentAction)
      .every((el) => el.disabled),
  );
  f.setState({ ...sample(), video: null, record: null, recordToken: "", player: {} });
  await f.poll();
  assert.equal(f.get("meter").children.length, 0);
  assert.equal(f.get("analyze").disabled, true);
});

test("popup polling is read-only, stops on close and untrusted clicks stay inert", async () => {
  const f = await setup();
  await f.get("analyze").emit("click", false);
  await f.get("options").emit("click", false);
  await f.poll();
  assert.ok(f.requests.every((message) => message.action === "state"));
  assert.equal(f.options(), 0);
  f.close();
  const count = f.requests.length;
  await f.poll();
  assert.equal(f.requests.length, count);
});

test("popup explains unavailable or outdated page controllers and ordinary tabs", async () => {
  const f = await setup({
    handler: async () => {
      throw new Error("synthetic disconnected");
    },
  });
  assert.match(f.get("status").textContent, /请刷新 B站视频页/);
  assert.equal(f.get("analyze").disabled, true);
  const g = await setup({ video: null });
  assert.equal(g.requests.length, 0);
  assert.equal(g.get("analyze").disabled, true);
});

test("a stale poll response cannot replace the state returned by a newer command", async () => {
  const gate = deferred();
  let reads = 0;
  const f = await setup({
    handler: async (message) => {
      if (message.action === "state" && ++reads === 2) {
        return gate.promise;
      }
      if (message.action === "toggle") {
        const state = sample();
        state.settings.autoSkip = false;
        return { ok: true, data: state };
      }
    },
  });
  const poll = f.poll();
  await f.get("toggle").emit("click");
  await flush();
  gate.resolve({ ok: true, data: sample() });
  await poll;
  assert.equal(f.get("toggle").textContent, "自动跳过广告");
  assert.equal(f.get("toggle")["aria-checked"], "false");
});

test("oversized transcripts require explicit confirmation with token-cost warning", async () => {
  let prompt = "";
  const f = await setup();
  f.sandbox.confirm = (message) => {
    prompt = message;
    return false;
  };
  const state = sample();
  state.record = null;
  state.recordToken = "";
  state.transcriptCharacters = 120001;
  state.video.duration = 120;
  f.setState(state);
  await f.poll();
  await f.get("analyze").emit("click");
  await flush();
  assert.match(prompt, /Token/);
  assert.match(prompt, /费用|计费/);
  assert.equal(
    f.requests.some((message) => message.action === "analyze"),
    false,
  );
});

test("long no-subtitle videos require confirmation before the existing ASR action", async () => {
  let prompt = "";
  const f = await setup();
  f.sandbox.confirm = (message) => {
    prompt = message;
    return true;
  };
  const state = sample();
  state.record = null;
  state.recordToken = "";
  state.asrRequired = true;
  state.video.duration = 40 * 60 + 1;
  f.setState(state);
  await f.poll();
  await f.get("analyze").emit("click");
  await flush();
  assert.match(prompt, /本地转写/);
  assert.match(prompt, /Token/);
  assert.match(prompt, /费用|计费/);
  assert.equal(f.requests.at(-1).action, "analyze");
});

test("long no-subtitle video with ASR disabled opens settings after confirmation", async () => {
  let prompt = "";
  const f = await setup();
  f.sandbox.confirm = (message) => {
    prompt = message;
    return true;
  };
  const state = sample();
  state.record = null;
  state.recordToken = "";
  state.asrRequired = true;
  state.video.duration = 40 * 60 + 1;
  state.settings.asrEnabled = false;
  f.setState(state);
  await f.poll();
  await f.get("analyze").emit("click");
  await flush();
  assert.match(prompt, /本地转写目前关闭/);
  assert.match(prompt, /Token/);
  assert.equal(f.options(), 1);
  assert.equal(
    f.requests.some((message) => message.action === "analyze"),
    false,
  );
});

test("correction control is unavailable until a record exists", async () => {
  const f = await setup();
  const state = sample();
  state.record = null;
  state.recordToken = "";
  f.setState(state);
  await f.poll();
  assert.equal(f.get("edit").disabled, true);
  assert.equal(f.get("correction").hidden, true);
});

test("popup manual correction edits segments and saves without a model call", async () => {
  const f = await setup({
    handler: async (message) => {
      if (message.action === "edit") {
        const state = sample();
        state.record.segments = message.segments.map((segment) => ({ ...segment, manual: true }));
        state.recordToken = "record:2";
        return { ok: true, data: state };
      }
    },
  });
  assert.equal(f.get("correction").hidden, true);
  await f.get("edit").emit("click");
  await flush();
  assert.equal(f.get("correction").hidden, false);
  assert.equal(f.get("correction-list").children.length, 1);
  // Drop the only segment, then mark "no ads" and save: the request carries an
  // empty segment list, proving edits are local-only and never trigger analysis.
  await f.get("correction-none").emit("click");
  await f.get("correction-save").emit("click");
  await flush();
  const last = f.requests.at(-1);
  assert.equal(last.action, "edit");
  assert.equal(Array.isArray(last.segments) && last.segments.length, 0);
  assert.equal(last.recordToken, "record:1");
});

test("popup loads the transcript for viewing and exports markers/transcript", async () => {
  const cues = [
    { from: 0, to: 9, content: "开场白" },
    { from: 10, to: 20, content: "赞助商插播，点击下方链接" },
  ];
  const downloads = [];
  const f = await setup({
    handler: async (message) => {
      if (message.action === "transcript") {
        return { ok: true, data: { video: ref, source: "bilibili:zh", cues } };
      }
    },
  });
  // Capture download payloads instead of driving a real browser Blob URL.
  f.sandbox.Blob = class {
    constructor(parts, options) {
      downloads.push({ text: parts.join(""), type: options?.type });
    }
  };
  f.sandbox.URL.createObjectURL = () => "blob:test";
  f.sandbox.URL.revokeObjectURL = () => {};
  f.sandbox.document.createElement = (tag) => new f.Element(tag);
  await f.get("transcript-toggle").emit("click");
  await flush();
  const request = f.requests.find((message) => message.action === "transcript");
  assert.ok(request, "transcript requested");
  assert.equal(f.get("transcript").hidden, false);
  assert.match(f.get("transcript-status").textContent, /2 句字幕/);
  assert.equal(f.get("transcript-list").children.length, 2);
  // Export CSV then JSON; both funnel through the shared serialiser.
  await f.get("export-csv").emit("click");
  await f.get("export-json").emit("click");
  assert.ok(downloads.some((item) => /开始\(秒\)/.test(item.text)));
  assert.ok(downloads.some((item) => item.text.includes('"transcript"')));
});

test("manually corrected shared markers expose a no-AI moderation submission", async () => {
  const f = await setup();
  const state = sample();
  state.record.sharedSource = true;
  state.record.manual = true;
  state.record.feedbackAvailable = true;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("upload").hidden, false);
  assert.equal(f.get("upload").textContent, "提交修正反馈（人工审核）");
  assert.equal(f.get("report").hidden, true);
  assert.match(f.get("upload-status").textContent, /不调用 AI/);
  await f.get("upload").emit("click");
  await flush();
  assert.equal(f.requests.at(-1).action, "upload");
});

test("popup exposes AI error reporting only for shared records and dispatches report action", async () => {
  const f = await setup();
  const state = sample();
  state.record.sharedSource = true;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("report").hidden, false);
  assert.equal(f.get("report").disabled, false);
  await f.get("report").emit("click");
  await flush();
  assert.equal(f.requests.at(-1).action, "report");
  state.settings.consent = false;
  f.setState(state);
  await f.poll();
  assert.equal(f.get("report").disabled, true);
});

function nextPart() {
  const state = sample();
  state.video = { ...ref, page: 2, route: `${ref.bvid}:p2` };
  state.record.video = { ...state.video, title: "第二集", duration: 100 };
  state.recordToken = "second:1";
  return state;
}

test("switching parts clears open subtitles and cannot export the first part with new markers", async () => {
  const f = await setup({
    handler: async (m) =>
      m.action === "transcript"
        ? {
            ok: true,
            data: {
              video: ref,
              source: "bilibili:zh",
              cues: [{ from: 1, to: 2, content: "previous-part-only" }],
            },
          }
        : undefined,
  });
  const downloads = [];
  f.sandbox.Blob = class {
    constructor(parts) {
      downloads.push(parts.join(""));
    }
  };
  f.sandbox.URL.createObjectURL = () => "blob:test";
  f.sandbox.URL.revokeObjectURL = () => {};
  await f.get("transcript-toggle").emit("click");
  await flush();
  assert.equal(f.get("transcript-list").children.length, 1);
  f.setState(nextPart());
  await f.poll();
  await f.get("export-json").emit("click");
  assert.equal(downloads.length, 1);
  assert.doesNotMatch(downloads[0], /previous-part-only/);
  assert.equal(f.get("transcript").hidden, true);
  assert.equal(f.get("transcript-list").children.length, 0);
});

test("late playlist transcript cannot replace the new item's transcript", async () => {
  const gate = deferred();
  let calls = 0;
  const f = await setup({
    handler: async (m) => {
      if (m.action !== "transcript") {
        return;
      }
      calls++;
      if (calls === 1) {
        return gate.promise;
      }
      return {
        ok: true,
        data: {
          video: nextPart().video,
          source: "bilibili:zh",
          cues: [{ from: 1, to: 2, content: "current" }],
        },
      };
    },
  });
  await f.get("transcript-toggle").emit("click");
  const state = nextPart();
  state.video.route = `list:${ref.bvid}:202`;
  f.setState(state);
  await f.poll();
  await f.get("transcript-toggle").emit("click");
  await flush();
  gate.resolve({ ok: true, data: { video: ref, source: "bilibili:zh", cues: [] } });
  await flush();
  assert.equal(calls, 2);
  assert.equal(f.get("transcript-list").children.length, 1);
});

test("a correction draft cannot be submitted under another part's record token", async () => {
  const f = await setup();
  await f.get("edit").emit("click");
  await f.get("correction-none").emit("click");
  f.setState(nextPart());
  await f.poll();
  await f.get("correction-save").emit("click");
  await flush();
  assert.equal(
    f.requests.some((m) => m.action === "edit"),
    false,
  );
  assert.equal(f.get("correction").hidden, true);
});

test("a delayed correction reply does not restore a previous video after navigation", async () => {
  const gate = deferred();
  const f = await setup({ handler: async (m) => (m.action === "edit" ? gate.promise : undefined) });
  await f.get("edit").emit("click");
  await f.get("correction-save").emit("click");
  f.setState(nextPart());
  await f.poll();
  gate.resolve({ ok: true, data: sample() });
  await flush();
  assert.equal(f.get("video-title").textContent, "第二集");
});
