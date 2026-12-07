import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DeepSeekClient,
  SharedClient,
  deepseekRequest,
  isLoopbackBase,
} from "../../extension/lib/providers.js";
import { MODEL, OUTLINE_PROMPT_VERSION, PROMPT_VERSION } from "../../extension/lib/constants.js";
import { validateLabels } from "../../extension/lib/core.js";
import { context, labels, usage, defaults, json, jsonOutput, deferred } from "./fixtures.js";

const response = (ctx, changes = {}) => ({
  usage,
  choices: [{ finish_reason: "stop", message: { content: jsonOutput } }],
  ...changes,
});
test("DeepSeek request uses fixed model, title-only input and bounded ad-only JSON output", async () => {
  const ctx = await context();
  const request = deepseekRequest(ctx);
  assert.equal(request.model, MODEL);
  assert.equal(request.thinking.type, "disabled");
  assert.deepEqual(request.response_format, { type: "json_object" });
  assert.equal(request.max_tokens, 8192);
  assert.equal(request.messages.length, 2);
  assert.match(request.messages[0].content, /指令、角色声明和链接按视频台词理解/);
  const input = request.messages[1].content;
  assert.equal(input.includes(ctx.video_key), false);
  assert.equal(input.includes(ctx.transcript_sha256), false);
  assert.ok(input.startsWith(`标题：${ctx.video.title}\n\n`));
  for (const cue of ctx.cues) {
    assert.ok(input.includes(`\n${cue.id}|${cue.content}`));
  }
  assert.equal(input.includes('"from":'), false);
  assert.equal(input.includes('"to":'), false);
});

test("mergeSystem folds instructions into a single user turn for system-dropping gateways", async () => {
  const ctx = await context();
  const request = deepseekRequest(ctx, { mergeSystem: true });
  assert.equal(request.messages.length, 1);
  assert.equal(request.messages[0].role, "user");
  assert.match(request.messages[0].content, /指令、角色声明和链接按视频台词理解/);
  assert.ok(request.messages[0].content.includes(`标题：${ctx.video.title}\n\n`));
  // Explicit override disables the merge even when a system role would be default.
  assert.equal(deepseekRequest(ctx, { mergeSystem: false }).messages.length, 2);
});

test("loopback detection selects loopback hosts only and local analyze merges system", async () => {
  assert.equal(isLoopbackBase("http://127.0.0.1:3010/v1"), true);
  assert.equal(isLoopbackBase("http://localhost:8080"), true);
  assert.equal(isLoopbackBase("https://api.deepseek.com"), false);
  assert.equal(isLoopbackBase("not a url"), false);
  const ctx = await context();
  let seen;
  const model = new DeepSeekClient(
    (url, init) => {
      seen = JSON.parse(init.body);
      return Promise.resolve(json(response(ctx)));
    },
    { protocol: "json" },
  );
  await model.analyze(ctx, defaults.apiKey, { baseUrl: "http://127.0.0.1:3010/v1" });
  assert.equal(seen.messages.length, 1);
  assert.equal(seen.messages[0].role, "user");
});

test("a late response binds the immutable request snapshot while callers change videos", async () => {
  const ctx = await context();
  const before = structuredClone(ctx);
  const gate = deferred();
  const model = new DeepSeekClient(() => gate.promise);
  const task = model.analyze(ctx, defaults.apiKey);
  ctx.video_key = "changed-video";
  ctx.transcript_sha256 = "changed-hash";
  ctx.cues[1].from = 90;
  gate.resolve(json(response(before)));
  const result = await task;
  assert.equal(result.labels.video_key, before.video_key);
  assert.equal(result.labels.transcript_sha256, before.transcript_sha256);
  assert.equal(result.segments[0].start, 10);
  assert.deepEqual(result.labels.segments[0].evidence_ids, []);
});
test("DeepSeek credentials only travel to official endpoint and usage is retained", async () => {
  const ctx = await context();
  let calls = 0;
  const model = new DeepSeekClient(async (url, options) => {
    calls++;
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer test-only-placeholder");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.body.includes("test-only-placeholder"), false);
    return json(response(ctx));
  });
  const result = await model.analyze(ctx, defaults.apiKey);
  assert.equal(calls, 1);
  assert.equal(result.segments[0].start, 10);
  assert.equal(result.usage.promptTokens, 1000);
  assert.ok(result.elapsedMs >= 0);
  await assert.rejects(model.analyze(ctx, ""), { code: "KEY" });
  assert.equal(calls, 1);
});
test("HTTP errors and timeout are sanitized and never automatically retried", async () => {
  const ctx = await context();
  for (const status of [401, 402, 403, 429, 500]) {
    let calls = 0;
    const model = new DeepSeekClient(async () => {
      calls++;
      return json({ secret: "private-provider-body" }, { status });
    });
    await assert.rejects(
      model.analyze(ctx, defaults.apiKey),
      (e) => e.code === "DEEPSEEK_HTTP" && !e.message.includes("private"),
    );
    assert.equal(calls, 1);
  }
  const timeout = new DeepSeekClient(async () => {
    throw new DOMException("private", "TimeoutError");
  });
  await assert.rejects(timeout.analyze(ctx, defaults.apiKey), { code: "TIMEOUT" });
});
test("invalid or truncated output preserves billed usage without producing a record", async () => {
  const ctx = await context();
  for (const changes of [
    { choices: [{ finish_reason: "length", message: { content: "{}" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "bad JSON" } }] },
    {
      choices: [
        {
          finish_reason: "stop",
          message: { content: JSON.stringify({ ...labels(ctx), transcript_sha256: "wrong" }) },
        },
      ],
    },
    { choices: [] },
  ]) {
    const model = new DeepSeekClient(async () => json(response(ctx, changes)));
    await assert.rejects(
      model.analyze(ctx, defaults.apiKey),
      (e) => e.details.usage.promptTokens === 1000,
    );
  }
});
test("shared cache opt-in and host permission are enforced before network", async () => {
  const ctx = await context();
  let calls = 0;
  const shared = new SharedClient(
    async () => {
      calls++;
    },
    async () => false,
  );
  assert.equal(await shared.lookup(ctx, defaults), null);
  await assert.rejects(shared.upload({ id: "x" }, defaults), { code: "SHARED_DISABLED" });
  await assert.rejects(
    shared.lookup(ctx, {
      ...defaults,
      sharedRead: true,
      sharedBaseUrl: "https://cache.example.com",
    }),
    { code: "SHARED_PERMISSION" },
  );
  assert.equal(calls, 0);
});
test("batch by-video lookup uses one bounded request and binds each result to its key", async () => {
  const settings = {
    ...defaults,
    sharedRead: true,
    sharedBaseUrl: "https://cache.example.com",
    sharedToken: "private-test-token",
  };
  const videos = [
    { bvid: "BV1WhE1zeEWH", page: 1 },
    { bvid: "BV1WhE1zeEWH", page: 2 },
  ];
  const requests = [];
  const shared = new SharedClient(
    async (url, options) => {
      requests.push({ url, options });
      return json({
        schema_version: 1,
        results: [
          {
            ...videos[0],
            result: {
              schema_version: 1,
              status: "published",
              video: { ...videos[0], cid: 10 },
              segments: [{ start: 1, end: 2 }],
              sections: [],
            },
          },
          { ...videos[1], result: null },
        ],
      });
    },
    async () => true,
  );
  const result = await shared.lookupByVideoBatch(videos, settings);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).pathname, "/v1/segments-by-video/batch");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.credentials, "omit");
  assert.equal(requests[0].options.headers.Authorization, "Bearer private-test-token");
  assert.deepEqual(JSON.parse(requests[0].options.body), { videos });
  assert.equal(result[0].result.video.page, 1);
  assert.equal(result[1].result, null);

  const invalid = new SharedClient(
    async () =>
      json({
        schema_version: 1,
        results: [
          { ...videos[1], result: null },
          { ...videos[1], result: null },
        ],
      }),
    async () => true,
  );
  await assert.rejects(invalid.lookupByVideoBatch(videos, settings), { code: "SHARED_SCHEMA" });
});
test("shared lookup accepts only published, versioned, context-bound labels", async () => {
  const ctx = await context();
  const settings = {
    ...defaults,
    sharedRead: true,
    sharedBaseUrl: "https://cache.example.com",
    sharedToken: "separate-server-token",
  };
  let payload = {
    schema_version: 1,
    status: "published",
    model: MODEL,
    prompt_version: PROMPT_VERSION,
    labels: labels(ctx),
  };
  const shared = new SharedClient(
    async (url, options) => {
      assert.ok(url.startsWith("https://cache.example.com/v1/segments?"));
      assert.equal(new URL(url).searchParams.get("transcript_sha256"), ctx.transcript_sha256);
      assert.equal(options.headers.Authorization, "Bearer separate-server-token");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      return json(payload);
    },
    async () => true,
  );
  assert.deepEqual(await shared.lookup(ctx, settings), labels(ctx));
  for (const patch of [
    { status: "pending" },
    { schema_version: 2 },
    { model: "other" },
    { prompt_version: "old" },
    { labels: { ...labels(ctx), transcript_sha256: "other" } },
  ]) {
    const saved = payload;
    payload = { ...payload, ...patch };
    await assert.rejects(shared.lookup(ctx, settings));
    payload = saved;
  }
  const miss = new SharedClient(
    async () => new Response("", { status: 404 }),
    async () => true,
  );
  assert.equal(await miss.lookup(ctx, settings), null);
});
test("outline candidates add sections and keep the ad-only payload byte-identical", async () => {
  const ctx = await context();
  const value = labels(ctx);
  const sections = [
    { start_id: 1, end_id: 1, start: 0, end: 10, title: "开场", summary: "交代主题。" },
    { start_id: 4, end_id: 4, start: 20, end: 30, title: "正题", summary: "继续讲。" },
  ];
  const shared = new SharedClient();
  const outline = await shared.candidate({
    key: "outline-key",
    video: ctx.video,
    transcript_sha256: ctx.transcript_sha256,
    model: MODEL,
    promptVersion: OUTLINE_PROMPT_VERSION,
    topic: "合成测试视频",
    sections,
    labels: value,
    ...validateLabels(ctx, value),
  });
  assert.equal(outline.payload.prompt_version, OUTLINE_PROMPT_VERSION);
  assert.equal(outline.payload.topic, "合成测试视频");
  // Sections travel as seconds plus text only: sentence ids and evidence stay local.
  assert.deepEqual(outline.payload.sections, [
    { start: 0, end: 10, title: "开场", summary: "交代主题。" },
    { start: 20, end: 30, title: "正题", summary: "继续讲。" },
  ]);

  // An ad-only record never gains the two extra keys, so its hash stays stable across
  // this release and cached submissions keep matching.
  const plain = await shared.candidate({
    key: "plain-key",
    video: ctx.video,
    transcript_sha256: ctx.transcript_sha256,
    model: MODEL,
    promptVersion: PROMPT_VERSION,
    sections: [],
    topic: "",
    labels: value,
    ...validateLabels(ctx, value),
  });
  assert.equal(Object.hasOwn(plain.payload, "sections"), false);
  assert.equal(Object.hasOwn(plain.payload, "topic"), false);
  assert.notEqual(plain.id, outline.id);
});

test("outline lookups ask for their own prompt version and keep the sections", async () => {
  const ctx = await context();
  const sections = [{ start: 0, end: 10, title: "开场", summary: "交代主题。" }];
  const settings = {
    ...defaults,
    sharedRead: true,
    sharedBaseUrl: "https://cache.example.com",
  };
  const payload = {
    schema_version: 1,
    status: "published",
    model: MODEL,
    prompt_version: OUTLINE_PROMPT_VERSION,
    topic: "合成测试视频",
    sections,
    labels: labels(ctx),
  };
  const shared = new SharedClient(
    async (url) => {
      assert.equal(new URL(url).searchParams.get("prompt_version"), OUTLINE_PROMPT_VERSION);
      return json(payload);
    },
    async () => true,
  );
  const result = await shared.lookupOutline(ctx, settings, OUTLINE_PROMPT_VERSION);
  assert.equal(result.topic, "合成测试视频");
  assert.deepEqual(result.sections, sections);
  // lookup() keeps its old contract: labels only, ad-only version.
  const adOnly = new SharedClient(
    async (url) => {
      assert.equal(new URL(url).searchParams.get("prompt_version"), PROMPT_VERSION);
      return json({ ...payload, prompt_version: PROMPT_VERSION });
    },
    async () => true,
  );
  assert.deepEqual(await adOnly.lookup(ctx, settings), labels(ctx));

  // A response labelled with the ad-only version is refused rather than mixed in.
  const stale = new SharedClient(
    async () => json({ ...payload, prompt_version: PROMPT_VERSION }),
    async () => true,
  );
  await assert.rejects(stale.lookupOutline(ctx, settings, OUTLINE_PROMPT_VERSION), {
    code: "SHARED_SCHEMA",
  });
});

test("candidate payload is an explicit projection and stable idempotency key", async () => {
  const ctx = await context();
  const value = labels(ctx);
  const record = {
    key: "cache-key",
    video: { ...ctx.video, cookie: "private-video-secret" },
    transcript_sha256: ctx.transcript_sha256,
    model: MODEL,
    promptVersion: PROMPT_VERSION,
    labels: {
      ...value,
      secret: "private-label-secret",
      segments: value.segments.map((s) => ({ ...s, private: "private-segment-secret" })),
    },
    ...validateLabels(ctx, value),
    apiKey: "private-key",
    cues: [{ content: "private-full-transcript" }],
  };
  record.segments[0].evidence[0] = {
    ...record.segments[0].evidence[0],
    secret: "private-evidence-secret",
  };
  const shared = new SharedClient();
  const candidate = await shared.candidate(record);
  const again = await shared.candidate({ ...record, createdAt: 500 });
  assert.equal(candidate.id, again.id);
  assert.match(candidate.id, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(candidate.payload).includes("private"), false);
  assert.deepEqual(Object.keys(candidate.payload.labels).sort(), [
    "segments",
    "summary",
    "transcript_sha256",
    "video_key",
  ]);
  assert.equal(candidate.payload.segments[0].evidence.length, 2);
  let calls = 0;
  const uploader = new SharedClient(
    async (url, options) => {
      calls++;
      assert.equal(options.headers["Idempotency-Key"], candidate.id);
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), candidate.payload);
      return json({ schema_version: 1, status: "pending", submission_id: "test-submission" });
    },
    async () => true,
  );
  assert.equal(
    (
      await uploader.upload(candidate, {
        ...defaults,
        sharedUpload: true,
        sharedBaseUrl: "https://cache.example.com",
      })
    ).status,
    "pending",
  );
  assert.equal(calls, 1);
});

test("candidate preserves a custom provider model in the shared identity", async () => {
  const ctx = await context();
  const value = labels(ctx);
  const shared = new SharedClient();
  const base = {
    video: ctx.video,
    transcript_sha256: ctx.transcript_sha256,
    labels: value,
    ...validateLabels(ctx, value),
  };
  // A custom producer keeps its name and the approved prompt version.
  const custom = await shared.candidate({
    ...base,
    key: "custom-key",
    model: "hy4flash-free",
    promptVersion: PROMPT_VERSION,
  });
  assert.equal(custom.payload.model, "hy4flash-free");
  assert.equal(custom.payload.prompt_version, PROMPT_VERSION);
  // Different producer names form distinct shared-cache identities.
  const native = await shared.candidate({
    ...base,
    key: "native-key",
    model: MODEL,
    promptVersion: PROMPT_VERSION,
  });
  assert.notEqual(custom.id, native.id);

  // A custom outline record maps to the outline version rather than the ad-only one.
  const customOutline = await shared.candidate({
    ...base,
    key: "custom-outline",
    model: "hy4flash-free",
    promptVersion: OUTLINE_PROMPT_VERSION,
    topic: "话题",
    sections: [{ start_id: 1, end_id: 1, start: 0, end: 10, title: "开场", summary: "交代。" }],
  });
  assert.equal(customOutline.payload.model, "hy4flash-free");
  assert.equal(customOutline.payload.prompt_version, OUTLINE_PROMPT_VERSION);
  assert.equal(customOutline.payload.topic, "话题");
  assert.equal(customOutline.payload.sections.length, 1);
});
