import {
  API_PRESETS,
  DEFAULT_API_BASE_URL,
  MODEL,
  OUTLINE_PROMPT_VERSION,
  PROMPT_VERSION,
  MAX_AUTO_ANALYSIS_CHARACTERS,
  LONG_VIDEO_CONFIRM_SECONDS,
} from "./constants.js";
import { ASR_VERSION, exemptVideo } from "./asr-config.js";
import { audioTrack } from "./audio.js";
import { matchFilter } from "./filter.js";
import {
  AppError,
  assert,
  cacheKey,
  identity,
  isNumber,
  publicRecord,
  safeError,
  sharedOrigin,
  validateLabels,
  canonical,
  normalize,
  subtitleCharacters,
  hash,
} from "./core.js";

const AUTO_RETRY_PAUSE_MS = 10 * 60 * 1000;

// Human facing name for the currently selected provider. A known preset keeps its
// own label so progress text names whatever service the user configured; anything
// else falls back to the model name the user typed.
function providerName(settings) {
  const model = settings.apiModel || MODEL;
  const baseUrl = settings.apiBaseUrl || DEFAULT_API_BASE_URL;
  const preset = API_PRESETS.find((item) => item.model === model && item.baseUrl === baseUrl);
  if (preset) {
    return preset.label.replace(/（默认）$/, "");
  }
  return model;
}

// A duplicate or revoked cache key is a terminal answer from the server, not a
// transient failure: the shared row for this video and subtitle version already
// exists (409) or was withdrawn by the operator (410). Both are reported as
// delivered so the outbox stops retrying, while the receipt keeps the real outcome
// visible to anyone inspecting local state.
function settledReceipt(error) {
  if (!(error instanceof AppError) || error.code !== "SHARED_HTTP") {
    return null;
  }
  const status = error.details?.status;
  if (status === 409) {
    return { schema_version: 1, status: "accepted", duplicate: true };
  }
  if (status === 410) {
    return { schema_version: 1, status: "revoked", duplicate: false };
  }
  return null;
}

// Manual correction keeps the model's cue anchors (start_id/end_id) intact and
// only adjusts the fine-grained times/brand. Records are edited without reloading
// the transcript, so validation clamps against the video duration and enforces
// ordering/non-overlap directly from the stored segment identifiers.
function normalizeEditedSegments(duration, segments) {
  assert(Array.isArray(segments) && segments.length <= 50, "OUTPUT", "广告段数量异常。");
  const ordered = [...segments].sort(
    (a, b) => Number(a.start) - Number(b.start) || Number(a.end) - Number(b.end),
  );
  let previousEnd = 0;
  return ordered.map((segment) => {
    assert(segment && typeof segment === "object", "OUTPUT", "广告段数据异常。");
    const first = segment.start_id;
    const last = segment.end_id;
    assert(
      Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first,
      "OUTPUT",
      "广告字幕编号异常。",
    );
    const brand = String(segment.brand ?? "").trim();
    assert(brand && brand.length <= 200, "OUTPUT", "广告品牌不能为空。");
    const reason =
      String(segment.reason ?? "")
        .trim()
        .slice(0, 2000) || "手动修正";
    const confidence = isNumber(segment.confidence)
      ? Math.min(Math.max(segment.confidence, 0), 1)
      : 1;
    let start = Number(segment.start);
    let end = Number(segment.end);
    assert(isNumber(start) && isNumber(end), "OUTPUT", "广告段时间格式异常。");
    start = Math.min(Math.max(start, 0), duration);
    end = Math.min(Math.max(end, 0), duration);
    assert(end > start, "OUTPUT", "广告段结束时间应晚于开始时间。");
    assert(start >= previousEnd, "OUTPUT", "广告段时间发生重叠。");
    previousEnd = end;
    const evidence_ids = Array.isArray(segment.evidence_ids)
      ? segment.evidence_ids.filter((i) => Number.isSafeInteger(i) && i >= first && i <= last)
      : [];
    const evidence = Array.isArray(segment.evidence) ? segment.evidence : [];
    return {
      start_id: first,
      end_id: last,
      brand,
      confidence,
      reason,
      evidence_ids: [...new Set(evidence_ids)],
      evidence: evidence.slice(0, 10),
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
    };
  });
}

export class AnalysisService {
  constructor({
    db,
    bili,
    model,
    shared,
    settings,
    asr,
    notify = () => {},
    taskLock = (_name, task) => task(),
  }) {
    Object.assign(this, { db, bili, model, shared, settings, asr, notify, taskLock });
    this.contexts = new Map();
    this.loading = new Map();
    this.inflight = new Map();
    this.resources = new Set();
    // Short-lived memo for the BV-only server probe. Page navigations and SPA route
    // changes ask again within seconds; without this every one of them pays a round
    // trip for an answer that cannot have changed that fast.
    this.videoProbe = new Map();
  }
  route(input) {
    const id = identity(input);
    return `${id.bvid}:p${id.page}`;
  }
  async withResource(name, task) {
    if (this.resources.has(name)) {
      throw new AppError(
        "BUSY",
        name === "asr"
          ? "另一个视频正在本地转写，请完成后重试。"
          : "另一个视频正在请求模型，请完成后重试。",
      );
    }
    this.resources.add(name);
    try {
      return await this.taskLock(name, task);
    } finally {
      this.resources.delete(name);
    }
  }
  async load(input, reuse = false, allowAsr = false, automatic = false, cacheOnly = false) {
    const route = this.route(input);
    const settings = await this.settings();
    const policy = JSON.stringify([
      settings.asrEnabled,
      settings.shortVideoExempt,
      settings.shortVideoMinutes,
      settings.filterEnabled,
      settings.filterUploaders,
      settings.filterTags,
    ]);
    const cached = this.contexts.get(route);
    if (
      reuse &&
      cached &&
      cached.policy === policy &&
      !cached.context.asrRequired &&
      Date.now() - cached.fetchedAt < 60000
    ) {
      return cached.context;
    }
    const taskKey = `${route}:${allowAsr}:${automatic}:${cacheOnly}:${policy}`;
    if (this.loading.has(taskKey)) {
      return this.loading.get(taskKey);
    }
    const progress = (stage, message) => this.notify(route, { stage, message });
    const promise = (async () => {
      const metadata = this.bili.metadata ? await this.bili.metadata(input) : null;
      if (metadata && exemptVideo(metadata.video, settings)) {
        return {
          video: metadata.video,
          exempt: true,
          cues: [],
          source: "",
          notice: `短视频豁免：时长小于${settings.shortVideoMinutes}分钟，已跳过字幕、转写与广告分析。`,
        };
      }
      // UP主 / 标签过滤：命中名单的视频不做字幕读取、转写和模型分析。
      const filterReason = metadata ? matchFilter(metadata.meta, settings) : null;
      if (filterReason) {
        return {
          video: metadata.video,
          filtered: true,
          cues: [],
          source: "",
          notice: `已按名单过滤：${filterReason}。`,
        };
      }
      try {
        return await this.bili.load(identity(input), progress, metadata);
      } catch (error) {
        if (
          error.code === "NO_SUBTITLE" &&
          metadata &&
          metadata.video.duration > LONG_VIDEO_CONFIRM_SECONDS &&
          (automatic || !settings.asrEnabled || !this.asr)
        ) {
          const notice = settings.asrEnabled
            ? "视频超过40分钟且没有字幕，已暂停自动转写。请手动确认是否下载音轨并本地转写；后续 AI 识别可能消耗大量 Token 并产生费用。"
            : "视频超过40分钟且没有字幕；本地转写当前关闭。先在设置中开启本地转写，再手动确认下载音轨并识别广告，后续 AI 可能消耗大量 Token 并产生费用。";
          return {
            video: metadata.video,
            cues: [],
            asrRequired: true,
            source: "",
            notice,
          };
        }
        if (error.code !== "NO_SUBTITLE" || !metadata || !settings.asrEnabled || !this.asr) {
          throw error;
        }
        const key = await hash({ video: metadata.video, asr: ASR_VERSION });
        const saved = await this.db.get("transcripts", key);
        if (saved) {
          const context = await normalize(
            metadata.video,
            saved.context.cues,
            `local-asr:${ASR_VERSION}`,
          );
          assert(
            context.transcript_sha256 === saved.context.transcript_sha256,
            "ASR_CACHE",
            "本地转写缓存校验失败。",
          );
          return context;
        }
        // Optional platform dependencies gate fresh ASR only; saved transcripts remain reusable.
        if (allowAsr || metadata.video.duration <= LONG_VIDEO_CONFIRM_SECONDS) {
          await this.asr.ensureAvailable?.();
        }
        if (!allowAsr) {
          return {
            video: metadata.video,
            cues: [],
            asrRequired: true,
            source: "",
            notice:
              !settings.apiKey || !settings.consent
                ? settings.sharedRead
                  ? "当前无可用字幕，可手动转写后查询共享缓存。首次下载约239MB模型；转写文本按本地语音转写区块的上传开关处理。"
                  : "当前无可用字幕。开启共享缓存后，可手动转写并查询已有标记。"
                : "当前无可用字幕，可使用本地语音转写后分析。首次下载约239MB模型。",
          };
        }
        if (cacheOnly) {
          assert(settings.sharedRead, "SHARED_DISABLED", "请先开启共享缓存查询。");
        } else {
          assert(
            settings.consent && settings.apiKey,
            "CONSENT",
            "请先配置Key并同意将转写字幕发送给所选 AI 服务商。",
          );
        }
        assert(!automatic || settings.autoAnalyze, "CONSENT", "自动分析已关闭。");
        // Reserve only the CPU path; subtitle/cache reads and model requests can proceed separately.
        const result = await this.withResource("asr", async () => {
          progress("audio", "正在获取视频音轨…");
          const track = await audioTrack(metadata.video, this.bili.fetcher);
          return this.asr.transcribe(
            metadata.video,
            track,
            settings.asrConcurrency,
            (text) => progress("asr", text),
            settings.asrModelSource,
          );
        });
        const context = await normalize(metadata.video, result.cues, `local-asr:${ASR_VERSION}`);
        await this.db.put("transcripts", {
          key,
          context,
          createdAt: Date.now(),
          asrVersion: ASR_VERSION,
          metrics: result.metrics,
        });
        return context;
      }
    })()
      .then(async (context) => {
        this.contexts.set(route, { context, fetchedAt: Date.now(), policy });
        await this.db.put("contexts", { route, context, fetchedAt: Date.now() });
        return context;
      })
      .finally(() => this.loading.delete(taskKey));
    this.loading.set(taskKey, promise);
    return promise;
  }
  contextInfo(context) {
    return {
      video: context.video,
      video_key: context.video_key,
      transcript_sha256: context.transcript_sha256,
      cueCount: context.cues.length,
      transcriptCharacters: context.transcriptCharacters ?? subtitleCharacters(context.cues),
      subtitleSource: context.source,
      exempt: Boolean(context.exempt),
      filtered: Boolean(context.filtered),
      asrRequired: Boolean(context.asrRequired),
    };
  }
  async metrics(context) {
    const events = (await this.db.all("events")).filter((row) => row.route === context.video_key);
    return {
      apiCalls: events.filter((row) => row.type === "api-call").length,
      cacheHits: events.filter((row) => row.type === "cache-hit").length,
    };
  }
  // BV-only local fast path: serve a previously stored segment set for this video
  // part straight from IndexedDB, matched on BV+page only (no transcript fingerprint,
  // no model call). Prefers a full analysis (cueCount>0) over a by-video echo, newest
  // first. Any failure is swallowed so the normal subtitle path continues.
  async localByVideo(input) {
    const id = identity(input);
    let rows;
    try {
      rows = await this.db.recordsByVideo(id.bvid, id.page);
    } catch {
      return null;
    }
    if (!rows || rows.length === 0) {
      return null;
    }
    // Only serve records that came from the by-video server path (source "shared"),
    // i.e. BV-handle echoes with absolute segment times. Full local analyses keep
    // their fingerprint-exact path so stale/corrupted bounds are re-derived and a
    // changed transcript still invalidates the cache.
    const eligible = rows.filter((row) => row && row.source === "shared");
    if (eligible.length === 0) {
      return null;
    }
    eligible.sort((a, b) => {
      const full = (b.cueCount > 0 ? 1 : 0) - (a.cueCount > 0 ? 1 : 0);
      return full !== 0 ? full : (b.createdAt || 0) - (a.createdAt || 0);
    });
    let record = eligible[0];
    if (!Array.isArray(record.segments) || record.segments.length === 0) {
      return null;
    }
    // Exact shared hits can also arrive through this fast path. Rebuild derived
    // review flags from the matching local transcript, never from server hints.
    if (!record.manual && record.transcript_sha256 && record.cueCount > 0) {
      try {
        const route = this.route(id);
        const saved = this.contexts.get(route) ?? (await this.db.get("contexts", route));
        const context = saved?.context;
        if (
          context?.video_key === record.video_key &&
          context?.transcript_sha256 === record.transcript_sha256
        ) {
          record = { ...record, ...validateLabels(context, record.labels) };
        }
      } catch {
        // Old rows may no longer have a usable transcript. Keep their absolute bounds.
      }
    }
    return {
      video: record.video,
      video_key: record.video_key,
      transcript_sha256: record.transcript_sha256 || "",
      cueCount: record.cueCount || 0,
      subtitleSource: "",
      exempt: false,
      filtered: false,
      asrRequired: false,
      record: publicRecord(record, "local-cache"),
      warning: "",
      notice: "",
      job: null,
      metrics: { apiCalls: 0, cacheHits: 1 },
      fastPath: true,
    };
  }
  // Coalesce and briefly memoise the BV-only server probe. Two windows for the same
  // video, a reload, or an SPA round trip inside the TTL all share one request; a miss
  // is remembered for much less time than a hit so a freshly published result is
  // picked up quickly.
  async probeByVideo(id, settings) {
    const key = `${id.bvid}:p${id.page}:${settings.sharedBaseUrl}`;
    const cached = this.videoProbe.get(key);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.payload;
    }
    if (cached?.pending) {
      return cached.pending;
    }
    const pending = this.shared
      .lookupByVideo(id, settings)
      .then((payload) => {
        this.videoProbe.set(key, {
          payload,
          expiresAt: Date.now() + (payload ? 60000 : 5000),
          pending: null,
        });
        return payload;
      })
      .catch((error) => {
        this.videoProbe.delete(key);
        throw error;
      });
    this.videoProbe.set(key, { payload: null, expiresAt: 0, pending });
    return pending;
  }
  // BV-only shared fast path: fetch a published segment set for this video part from the
  // shared cache without reading subtitles. Returns a prepare()-shaped payload whose
  // record carries absolute segment times (cueCount 0, subtitle source blank because no
  // transcript was read). Any failure is swallowed so the normal subtitle path continues.
  async sharedByVideo(input, prefetchedPayload = undefined) {
    if (!this.shared) {
      return null;
    }
    const settings = await this.settings();
    if (!settings.sharedRead) {
      return null;
    }
    const id = identity(input);
    let payload = prefetchedPayload;
    if (payload === undefined) {
      if (typeof this.shared.lookupByVideo !== "function") {
        return null;
      }
      try {
        payload = await this.probeByVideo(id, settings);
      } catch {
        return null;
      }
    }
    if (!payload || !Array.isArray(payload.segments) || payload.segments.length === 0) {
      return null;
    }
    const video = {
      ...id,
      cid: payload.video?.cid ?? 0,
      title: payload.video?.title ?? "",
      part: payload.video?.part ?? "",
      duration: payload.video?.duration ?? 0,
    };
    const segments = payload.segments
      .filter(
        (segment) =>
          Number.isFinite(segment.start) &&
          Number.isFinite(segment.end) &&
          segment.start < segment.end,
      )
      .map((segment) => ({
        start_id: 0,
        end_id: 0,
        brand: typeof segment.brand === "string" ? segment.brand : "",
        confidence: Number.isFinite(segment.confidence) ? segment.confidence : 0,
        reason: typeof segment.reason === "string" ? segment.reason : "",
        evidence_ids: [],
        evidence: [],
        start: segment.start,
        end: segment.end,
      }));
    if (segments.length === 0) {
      return null;
    }
    // Outline records publish their sections alongside the ads, so a by-video hit can
    // restore the whole outline without the transcript. Ad-only records send none.
    const sections = (Array.isArray(payload.sections) ? payload.sections : [])
      .filter(
        (section) =>
          Number.isFinite(section?.start) &&
          Number.isFinite(section?.end) &&
          section.start < section.end,
      )
      .map((section) => ({
        start: section.start,
        end: section.end,
        title: typeof section.title === "string" ? section.title : "",
        summary: typeof section.summary === "string" ? section.summary : "",
      }));
    const now = Date.now();
    const record = {
      key: `${video.bvid}:p${video.page}:${video.cid}:by-video`,
      version: 1,
      video,
      video_key: `${video.bvid}:p${video.page}:${video.cid}`,
      transcript_sha256: "",
      cueCount: 0,
      labels: { video_key: "", transcript_sha256: "", summary: payload.summary || "", segments },
      summary: payload.summary || "",
      segments,
      sections,
      topic: payload.topic || "",
      model: payload.model || MODEL,
      promptVersion: payload.prompt_version || PROMPT_VERSION,
      createdAt: now,
      source: "shared",
      usage: null,
      elapsedMs: 0,
    };
    // Persist locally (stable by-video key, so repeated loads overwrite rather than
    // duplicate) so the next visit is served straight from the local cache.
    try {
      await this.db.put("records", record);
    } catch {
      // A storage failure must not break the fast path; serving from memory still works.
    }
    await this.db.log({ type: "shared-hit", route: record.video_key });
    return {
      video,
      video_key: record.video_key,
      transcript_sha256: "",
      cueCount: 0,
      subtitleSource: "",
      exempt: false,
      filtered: false,
      asrRequired: false,
      record: publicRecord(record, "shared"),
      warning: "",
      notice: "",
      job: null,
      metrics: { apiCalls: 0, cacheHits: 1 },
      fastPath: true,
    };
  }
  async prefetchByVideo(inputs) {
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 10) {
      return { requested: 0, cached: 0 };
    }
    const settings = await this.settings();
    if (!settings.sharedRead || typeof this.shared?.lookupByVideoBatch !== "function") {
      return { requested: inputs.length, cached: 0 };
    }
    const videos = [];
    const seen = new Set();
    for (const input of inputs) {
      try {
        const id = identity(input);
        const key = `${id.bvid}:p${id.page}`;
        if (!seen.has(key)) {
          seen.add(key);
          videos.push(id);
        }
      } catch {
        return { requested: inputs.length, cached: 0 };
      }
    }
    const results = await this.shared.lookupByVideoBatch(videos, settings);
    let cached = 0;
    for (const item of results) {
      if (item.result && (await this.sharedByVideo(item, item.result))) {
        cached++;
      }
    }
    return { requested: videos.length, cached };
  }
  makeRecord(context, labels, details = {}) {
    const validated = validateLabels(context, labels);
    const model = details.model || MODEL;
    const promptVersion = details.promptVersion || PROMPT_VERSION;
    return {
      key: cacheKey(context, model, promptVersion),
      version: 1,
      video: context.video,
      video_key: context.video_key,
      transcript_sha256: context.transcript_sha256,
      cueCount: context.cues.length,
      labels,
      ...validated,
      // Outline mode carries the section list; ad-only records keep an empty list.
      sections: Array.isArray(details.sections) ? details.sections : [],
      topic: details.topic || (details.explanation?.topic ?? ""),
      model,
      promptVersion,
      createdAt: Date.now(),
      source: details.source || "deepseek",
      usage: details.usage || null,
      elapsedMs: details.elapsedMs || 0,
    };
  }
  async findRecord(context, allowShared = true, preferShared = false) {
    const settings = await this.settings();
    const model = settings.apiModel || MODEL;
    const promptVersion = settings.outlineEnabled ? OUTLINE_PROMPT_VERSION : PROMPT_VERSION;
    const cached = await this.db.get("records", cacheKey(context, model, promptVersion));
    let warning = "";
    const localResult = async () => {
      // Manually corrected records keep their edited segments (times may be
      // nudged off strict cue anchors); model records are re-validated.
      const validated = cached.manual
        ? { summary: cached.summary || "", segments: cached.segments }
        : validateLabels(context, cached.labels);
      assert(
        (cached.source === "shared" || cached.model === model) &&
          cached.promptVersion === promptVersion,
        "CACHE",
        "本地标记版本异常，请重新分析。",
      );
      await this.db.log({ type: "cache-hit", route: context.video_key });
      return {
        record: publicRecord(
          {
            ...cached,
            ...validated,
            video: context.video,
            video_key: context.video_key,
            transcript_sha256: context.transcript_sha256,
            cueCount: context.cues.length,
          },
          "local-cache",
        ),
        warning,
      };
    };
    if (cached && !preferShared) {
      return localResult();
    }
    // The requested model is a local lookup alias. Shared results retain their
    // producer model, including when a legacy built-in cache supplies the fallback.
    if (allowShared && settings.sharedRead) {
      try {
        const metadata = typeof this.shared.lookupOutline === "function";
        const outline = promptVersion === OUTLINE_PROMPT_VERSION;
        const payload = metadata
          ? await this.shared.lookupOutline(context, settings, promptVersion)
          : await this.shared.lookup(context, settings);
        if (payload) {
          const labels = metadata || outline ? payload.labels : payload;
          const producerModel = payload.model || MODEL;
          const unchanged =
            cached &&
            cached.model === producerModel &&
            canonical(cached.labels) === canonical(labels) &&
            canonical(cached.sections || []) === canonical(payload.sections || []);
          const record = unchanged
            ? {
                ...cached,
                ...validateLabels(context, labels),
                model: producerModel,
                sections: Array.isArray(payload.sections) ? payload.sections : [],
                topic: payload.topic || cached.topic || "",
                source: "shared",
              }
            : {
                ...this.makeRecord(context, labels, {
                  source: "shared",
                  model: producerModel,
                  promptVersion,
                  topic: payload.topic,
                  sections: payload.sections,
                }),
                key: cacheKey(context, model, promptVersion),
              };
          await this.db.put("records", record);
          await this.db.log({ type: "shared-hit", route: context.video_key });
          return { record: publicRecord(record), warning: "" };
        }
        if (preferShared) {
          warning = cached
            ? "线上暂无此标记，继续使用本地缓存。"
            : "线上暂无此标记，可使用个人 Key 分析。";
        }
      } catch (error) {
        warning = safeError(error).message;
      }
    } else if (preferShared) {
      warning = "线上缓存查询已关闭，可在设置中开启。";
    }
    return cached ? localResult() : { record: null, warning };
  }
  async prepare(input, { preferShared = false, transcribeForCache = false } = {}) {
    // By-video fast path: match on BV+page only (no transcript fingerprint), so a
    // previously fetched result can be served without any subtitle/ASR/model work.
    // Local copy first (instant, offline), then the shared server; the shared result
    // is written back locally so the next load is served straight from the local cache.
    // Outline records publish their section list too, so the same path serves both modes.
    const local = await this.localByVideo(input);
    if (local) {
      return local;
    }
    const fast = await this.sharedByVideo(input);
    if (fast) {
      return fast;
    }
    // Explicit cache-only transcription can prepare an input fingerprint without model authorization.
    const context = await this.load(input, false, transcribeForCache, false, transcribeForCache);
    if (context.exempt || context.asrRequired || context.filtered) {
      return { ...this.contextInfo(context), record: null, notice: context.notice };
    }
    const found = await this.findRecord(context, true, preferShared);
    const settings = await this.settings();
    const cacheOnly = !settings.apiKey || !settings.consent;
    const notice =
      cacheOnly && !found.record && !found.warning
        ? settings.sharedRead
          ? "共享缓存暂未收录匹配标记。可稍后再查，或配置 API Key 并授权后自行识别。"
          : "本地缓存暂无匹配标记。可在设置中开启共享缓存，或配置 API Key 自行识别。"
        : "";
    return {
      ...this.contextInfo(context),
      ...found,
      warning: found.warning || "",
      notice,
      job: await this.db.get("jobs", this.route(input)),
      metrics: await this.metrics(context),
    };
  }
  async reportError(input, key) {
    const settings = await this.settings();
    assert(settings.sharedUpload, "SHARED_DISABLED", "报告错误需要开启共享上传。");
    assert(
      settings.consent && settings.apiKey,
      "CONSENT",
      "报告错误会重新调用 AI，请先配置 API Key 并授权字幕发送。",
    );
    assert(!this.inflight.has(this.route(input)), "BUSY", "当前视频仍在处理中，请完成后重试。");
    const record = await this.db.get("records", key);
    assert(
      record &&
        record.video.bvid === identity(input).bvid &&
        record.video.page === identity(input).page &&
        ["shared", "shared-cache"].includes(record.source),
      "CACHE",
      "请先读取要报告的共享标记。",
    );
    const original = {
      bvid: record.video.bvid,
      page: record.video.page,
      cid: record.video.cid,
      transcript_sha256: record.transcript_sha256,
      model: record.model,
      prompt_version: record.promptVersion,
    };
    return this.analyze(input, { force: true, reportOriginal: original });
  }

  analyze(input, options = {}) {
    const route = this.route(input);
    if (this.inflight.has(route)) {
      return this.inflight.get(route);
    }
    const task = this.perform(input, options).finally(() => {
      this.inflight.delete(route);
    });
    this.inflight.set(route, task);
    return task;
  }
  // Return the stored transcript cues for a video (used by transcript view/export).
  // Reads the in-memory context first, then the persisted `contexts` store; returns
  // null when no subtitle/ASR transcript has been cached for this route.
  async transcript(input) {
    const route = this.route(input);
    const memory = this.contexts.get(route);
    if (memory?.context?.cues?.length) {
      return {
        video: memory.context.video,
        source: memory.context.source,
        cues: memory.context.cues,
      };
    }
    const saved = await this.db.get("contexts", route);
    if (saved?.context?.cues?.length) {
      return { video: saved.context.video, source: saved.context.source, cues: saved.context.cues };
    }
    return null;
  }
  async perform(input, { force = false, automatic = false, reportOriginal = null } = {}) {
    const route = this.route(input);
    const previous = await this.db.get("jobs", route);
    const job = {
      retryGuards: (previous?.retryGuards ?? []).filter((guard) => guard.until > Date.now()),
      route,
      id: crypto.randomUUID(),
      status: "running",
      startedAt: Date.now(),
      stage: "subtitle",
      message: "正在准备字幕…",
    };
    const update = async (patch) => {
      Object.assign(job, patch, { updatedAt: Date.now() });
      await this.db.put("jobs", { ...job });
      this.notify(route, { job });
    };
    await update({});
    try {
      let context = await this.load(input, true, true, automatic);
      if (reportOriginal) {
        assert(
          ["bvid", "page", "cid"].every((key) => context.video?.[key] === reportOriginal[key]),
          "BINDING",
          "视频已切换，请重新读取共享缓存后报告。",
        );
      }
      if (context.asrRequired) {
        await update({ status: "done", stage: "manual-confirm", message: context.notice });
        return { ...this.contextInfo(context), record: null, notice: context.notice, job };
      }
      if (context.filtered) {
        await update({ status: "done", stage: "filtered", message: context.notice });
        return { ...this.contextInfo(context), record: null, notice: context.notice, job };
      }
      const afterLoad = await this.settings();
      if (context.exempt || exemptVideo(context.video, afterLoad)) {
        context = {
          ...context,
          exempt: true,
          notice: `短视频豁免：时长小于${afterLoad.shortVideoMinutes}分钟，已跳过广告分析。`,
        };
        await update({ status: "done", stage: "exempt", message: context.notice });
        return { ...this.contextInfo(context), record: null, notice: context.notice, job };
      }
      if (!force) {
        const existing = await this.findRecord(context);
        if (existing.record) {
          await update({
            status: "done",
            stage: "cached",
            message: "已命中缓存，本轮模型请求 0 次。",
          });
          return {
            ...this.contextInfo(context),
            ...existing,
            job,
            metrics: await this.metrics(context),
          };
        }
      }
      const transcriptCharacters = context.transcriptCharacters ?? subtitleCharacters(context.cues);
      if (
        automatic &&
        (transcriptCharacters > MAX_AUTO_ANALYSIS_CHARACTERS ||
          context.video.duration > LONG_VIDEO_CONFIRM_SECONDS)
      ) {
        const notice =
          "字幕超过12万字符或视频超过40分钟，已暂停自动识别。请在视频页确认；继续可能消耗大量 Token 并产生较高费用。";
        await update({ status: "done", stage: "manual-confirm", message: notice });
        return { ...this.contextInfo(context), record: null, notice, job };
      }
      const settings = await this.settings();
      if (exemptVideo(context.video, settings)) {
        await update({ status: "done", stage: "exempt", message: "当前视频已按时长豁免。" });
        return {
          ...this.contextInfo(context),
          exempt: true,
          record: null,
          notice: job.message,
          job,
        };
      }
      assert(settings.consent, "CONSENT", "请在设置中确认将视频字幕发送给所选 AI 服务商。");
      assert(settings.apiKey, "KEY", "请先配置所选 AI 服务商的 API Key。");
      assert(!automatic || settings.autoAnalyze, "CONSENT", "自动分析当前处于关闭状态。");
      const providerLabel = providerName(settings);
      const outline = Boolean(settings.outlineEnabled);
      const requestKey = cacheKey(
        context,
        settings.apiModel || MODEL,
        outline ? OUTLINE_PROMPT_VERSION : PROMPT_VERSION,
      );
      const guard = job.retryGuards.find((entry) => entry.key === requestKey);
      const remaining = (guard?.until ?? 0) - Date.now();
      if (automatic && remaining > 0) {
        const minutes = Math.ceil(remaining / 60_000);
        const notice = `上次识别未完成，可能已计费。为避免重复扣费，暂停自动识别约 ${minutes} 分钟。可手动重试。`;
        await update({ status: "done", stage: "retry-paused", message: notice });
        return {
          ...this.contextInfo(context),
          record: null,
          notice,
          job,
          metrics: await this.metrics(context),
        };
      }
      const otherGuards = job.retryGuards.filter((entry) => entry.key !== requestKey);
      const analysis = await this.withResource("model", async () => {
        // Persist before sending: a terminated MV3 worker cannot run catch/finally.
        await update({
          retryGuards: [
            ...otherGuards,
            { key: requestKey, until: Date.now() + AUTO_RETRY_PAUSE_MS },
          ],
          stage: "model",
          message: outline
            ? `${providerLabel} 正在分段并识别广告…`
            : `${providerLabel} 正在识别广告…`,
        });
        await this.db.log({
          type: "api-call",
          route: context.video_key,
          model: settings.apiModel || MODEL,
        });
        return this.model.analyze(context, settings.apiKey, {
          model: settings.apiModel || MODEL,
          baseUrl: settings.apiBaseUrl,
          providerLabel,
          outline,
        });
      });
      const finalSettings = await this.settings();
      if (exemptVideo(context.video, finalSettings)) {
        await update({
          status: "done",
          stage: "exempt",
          message: "短视频豁免已开启，当前视频保留完整播放。",
        });
        return {
          ...this.contextInfo(context),
          record: null,
          exempt: true,
          notice: job.message,
          job,
        };
      }
      await update({
        stage: "validate",
        message: "正在校验时间段并保存到本地…",
        usage: analysis.usage,
      });
      const record = this.makeRecord(context, analysis.labels, {
        ...analysis,
        promptVersion: outline ? OUTLINE_PROMPT_VERSION : PROMPT_VERSION,
        sections: analysis.sections,
      });
      if (reportOriginal) {
        record.reportOriginal = { ...reportOriginal };
      }
      await this.db.put("records", record);
      job.retryGuards = otherGuards;
      await this.db.log({
        type: "analysis-done",
        route: context.video_key,
        elapsedMs: analysis.elapsedMs,
        usage: analysis.usage,
      });
      let warning = "";
      let uploadNotice = "";
      try {
        // Read the latest switches after the model finishes so an in-flight
        // analysis respects changes made in the settings page.
        const latest = await this.settings();
        // Both modes publish to the shared cache: ad-only records keep their original
        // shape, outline records add the section list so others can reuse the outline.
        if (latest.sharedUpload && (latest.autoUpload || reportOriginal)) {
          await update({
            stage: "upload",
            message: outline
              ? "分段提纲已保存，正在自动上传线上缓存…"
              : "广告标记已保存，正在自动上传线上缓存…",
          });
          const receipt = await this.upload(record.key, { automatic: !reportOriginal });
          if (receipt) {
            uploadNotice = reportOriginal
              ? "错误报告和重新分析结果已提交，等待云端核验；原共享标记未自动覆盖。"
              : receipt.status === "accepted"
                ? "已自动上传线上缓存。"
                : "已自动提交，等待共享服务收录。";
          }
          // Opportunistic backfill: every analysis also drains records that were
          // analysed before upload was enabled. It runs detached so a slow or
          // unreachable server never delays the "done" message.
          void this.syncPending({ automatic: true }).catch(() => {});
        }
      } catch (error) {
        // Sharing is best-effort: the validated local analysis remains usable.
        warning = `广告标记已保存在本地。自动上传暂未完成：${safeError(error).message} 可点击「上传到线上缓存」重试。`;
      }
      await update({
        status: "done",
        stage: "done",
        message: outline
          ? `已生成 ${record.sections.length} 段提纲，识别到 ${record.segments.length} 个广告区间。${uploadNotice}`
          : `已识别 ${record.segments.length} 个广告区间。${uploadNotice}`,
      });
      return {
        ...this.contextInfo(context),
        record: publicRecord(record),
        warning,
        notice: job.message,
        job,
        metrics: await this.metrics(context),
      };
    } catch (error) {
      await update({
        status: "error",
        stage: "error",
        message: safeError(error).message,
        error: safeError(error),
        usage: error.details?.usage || null,
      });
      await this.db.log({
        type: "analysis-error",
        route,
        code: safeError(error).code,
        usage: error.details?.usage || null,
      });
      throw error;
    }
  }
  // Persist a manual correction: users can adjust boundaries, rename the brand,
  // delete a segment, or mark "no ads". The saved record is flagged `manual` so
  // it bypasses model re-validation while still being served as a normal record.
  async editRecord(key, edit = {}) {
    const record = await this.db.get("records", key);
    assert(record, "CACHE", "请先生成并保存广告标记。");
    const segments = normalizeEditedSegments(record.video.duration, edit.segments || []).map(
      (segment) => ({ ...segment, manual: true }),
    );
    const summary =
      typeof edit.summary === "string" ? edit.summary.slice(0, 4000) : record.summary || "";
    const labels = {
      ...(record.labels || {}),
      video_key: record.video_key,
      transcript_sha256: record.transcript_sha256,
      summary,
      segments: segments.map(({ start_id, end_id, brand, confidence, reason, evidence_ids }) => ({
        start_id,
        end_id,
        brand,
        confidence,
        reason,
        evidence_ids,
      })),
    };
    const isShared = ["shared", "shared-cache"].includes(record.source);
    const reportOriginal = isShared
      ? record.reportOriginal || {
          bvid: record.video.bvid,
          page: record.video.page,
          cid: record.video.cid,
          transcript_sha256: record.transcript_sha256,
          model: record.model,
          prompt_version: record.promptVersion,
        }
      : record.reportOriginal;
    const updated = {
      ...record,
      labels,
      segments,
      summary,
      ...(reportOriginal ? { reportOriginal } : {}),
      manual: true,
      editedAt: Date.now(),
      source: record.source || "deepseek",
      createdAt: record.createdAt,
    };
    // A manual edit changes the payload; drop the previous upload receipts so a
    // fresh candidate can be submitted, but keep the record identity stable.
    // Without this the background sweep would see a "sent" row and skip the edit.
    for (const row of await this.db.all("outbox")) {
      if (row.recordKey === key) {
        await this.db.remove("outbox", row.id);
      }
    }
    await this.db.put("records", updated);
    await this.db.log({ type: "manual-edit", route: record.video_key });
    return { record: publicRecord(updated) };
  }
  async upload(key, { automatic = false } = {}) {
    const settings = await this.settings();
    if (automatic && (!settings.sharedUpload || !settings.autoUpload)) {
      return null;
    }
    assert(settings.sharedUpload, "SHARED_DISABLED", "请先在设置中启用候选上传。");
    const origin = sharedOrigin(settings.sharedBaseUrl);
    assert(origin, "SHARED_CONFIG", "请配置共享服务域名。");
    const record = await this.db.get("records", key);
    assert(record, "CACHE", "请先生成并保存广告标记。");
    assert(
      !["shared", "shared-cache"].includes(record.source) ||
        (record.manual && record.reportOriginal),
      "SHARED_ECHO",
      "共享缓存不能作为独立识别结果再次投稿；请先修正标记或重新分析后反馈。",
    );
    if (automatic && exemptVideo(record.video, settings)) {
      return null;
    }
    const candidate = await this.shared.candidate(record);
    // Scope local receipts to their destination. The HTTP idempotency key remains
    // the payload hash, while changing servers creates an independent outbox row.
    const entry = {
      ...candidate,
      id: `${origin}:${candidate.id}`,
      origin,
      idempotencyKey: candidate.id,
    };
    const previous = await this.db.get("outbox", entry.id);
    if (previous?.status === "sent") {
      return previous.receipt;
    }
    await this.db.put("outbox", entry);
    try {
      const receipt = await this.shared.upload(candidate, settings);
      await this.db.put("outbox", { ...entry, status: "sent", receipt, sentAt: Date.now() });
      return receipt;
    } catch (error) {
      // A duplicate or a revoked record is final: the server already holds a row for
      // this cache key, so retrying can never succeed. Recording it as delivered keeps
      // the startup sweep from re-submitting it on every wake.
      const settled = settledReceipt(error);
      if (settled) {
        await this.db.put("outbox", {
          ...entry,
          status: "sent",
          receipt: settled,
          sentAt: Date.now(),
        });
        return settled;
      }
      await this.db.put("outbox", { ...entry, status: "error", error: safeError(error) });
      throw error;
    }
  }
  // Backfill everything this browser has analysed but never pushed: turning the
  // upload switch on should not leave earlier records stranded. Runs are serial and
  // share one lock, so a settings save, a finished analysis and a manual sweep can
  // all ask for a sync without flooding the server or duplicating submissions.
  async syncPending({ automatic = true } = {}) {
    if (this.syncTail) {
      return this.syncTail;
    }
    this.syncTail = this.runSyncPending({ automatic }).finally(() => {
      this.syncTail = null;
    });
    return this.syncTail;
  }
  async runSyncPending({ automatic }) {
    const settings = await this.settings();
    if (automatic && (!settings.sharedUpload || !settings.autoUpload)) {
      return { total: 0, sent: 0, failed: 0, skipped: 0 };
    }
    if (!settings.sharedUpload) {
      return { total: 0, sent: 0, failed: 0, skipped: 0 };
    }
    const origin = sharedOrigin(settings.sharedBaseUrl);
    assert(origin, "SHARED_CONFIG", "请配置共享服务域名。");
    const records = (await this.db.all("records")).sort((a, b) => a.createdAt - b.createdAt);
    const receipts = await this.db.all("outbox");
    // A record is pending when its current payload has no matching "sent" row. Rows
    // are keyed by payload hash, so an edited record is pending again by construction.
    const sent = new Set(receipts.filter((row) => row.status === "sent").map((row) => row.id));
    const result = { total: records.length, sent: 0, failed: 0, skipped: 0 };
    for (const record of records) {
      if (
        ["shared", "shared-cache"].includes(record.source) ||
        exemptVideo(record.video, settings)
      ) {
        result.skipped += 1;
        continue;
      }
      const candidate = await this.shared.candidate(record);
      if (sent.has(`${origin}:${candidate.id}`)) {
        result.skipped += 1;
        continue;
      }
      try {
        await this.upload(record.key, { automatic });
        result.sent += 1;
      } catch (error) {
        // One unreachable record must not abort the sweep; keep going and report the count.
        result.failed += 1;
        await this.db.log({
          type: "sync-error",
          route: record.video_key,
          code: safeError(error).code,
        });
      }
    }
    await this.db.log({ type: "sync-done", ...result });
    return result;
  }
}
