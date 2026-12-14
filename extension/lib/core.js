import {
  DEFAULT_SETTINGS,
  DEFAULT_SHARED_URL,
  RETIRED_SHARED_URLS,
  MODEL,
  PROMPT_VERSION,
  PRICING,
  DEFAULT_API_BASE_URL,
} from "./constants.js";
import { canonicalModelSourceId, modelSource } from "./asr-config.js";
import { selectUsagePrice } from "./pricing.js";

export class AppError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}
export function assert(condition, code, message) {
  if (!condition) {
    throw new AppError(code, message);
  }
}
export const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
export const isId = (value) => Number.isSafeInteger(value) && value > 0;
export function identity(input) {
  assert(input && /^BV[0-9A-Za-z]{10}$/.test(input.bvid), "VIDEO", "视频 BV 号异常。");
  const page = input.page ?? 1;
  assert(isId(page) && page <= 1000, "VIDEO", "分 P 参数异常。");
  return { bvid: input.bvid, page };
}
export function fromUrl(value) {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})\/?$/);
    if (url.protocol !== "https:" || url.hostname !== "www.bilibili.com" || !match) {
      return null;
    }
    return identity({ bvid: match[1], page: Number(url.searchParams.get("p") || 1) });
  } catch {
    return null;
  }
}
export function pageRouteFromUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "www.bilibili.com") {
      return null;
    }
    const video = fromUrl(value);
    if (video) {
      return { kind: "video", route: `${video.bvid}:p${video.page}`, ...video };
    }
    if (/^\/list\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
      const bvid = url.searchParams.get("bvid");
      const oid = Number(url.searchParams.get("oid"));
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid || "") || !isId(oid)) {
        return null;
      }
      return { kind: "list", route: `list:${bvid}:${oid}`, bvid, oid };
    }
    const episode = url.pathname.match(/^\/bangumi\/play\/ep([1-9]\d*)\/?$/);
    if (episode) {
      const episodeId = Number(episode[1]);
      if (!isId(episodeId)) {
        return null;
      }
      return { kind: "bangumi", route: `bangumi:ep${episodeId}`, episodeId };
    }
    return null;
  } catch {
    return null;
  }
}
export function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
export async function hash(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(typeof value === "string" ? value : canonical(value)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function subtitleCharacters(cues) {
  return cues.reduce((count, cue) => count + cue.content.length, 0);
}
export async function normalize(videoInput, body, source = "bilibili:ai-zh") {
  const id = identity(videoInput);
  assert(
    isId(videoInput.cid) && isNumber(videoInput.duration) && videoInput.duration > 0,
    "VIDEO",
    "视频身份或时长异常。",
  );
  const video = {
    ...id,
    cid: videoInput.cid,
    duration: videoInput.duration,
    title: String(videoInput.title || "").slice(0, 500),
    part: String(videoInput.part || "").slice(0, 500),
  };
  assert(
    Array.isArray(body) && body.length > 0 && body.length <= 10000,
    "SUBTITLE",
    "需要有效的带时间戳字幕。",
  );
  let previous = -1;
  const cues = body.map((cue, index) => {
    assert(cue && isNumber(cue.from) && isNumber(cue.to), "SUBTITLE", "字幕时间格式异常。");
    const start = Math.round(cue.from * 1000) / 1000;
    const end = Math.round(Math.min(cue.to, video.duration) * 1000) / 1000;
    assert(
      start >= 0 && start < end && start >= previous && cue.to <= video.duration + 1,
      "SUBTITLE",
      "字幕时间轴异常。",
    );
    assert(
      typeof cue.content === "string" && cue.content.trim() && cue.content.length <= 10000,
      "SUBTITLE",
      "字幕文本异常。",
    );
    previous = start;
    return { id: index + 1, from: start, to: end, content: cue.content.trim() };
  });
  return {
    version: 1,
    video,
    cues,
    transcriptCharacters: subtitleCharacters(cues),
    source,
    video_key: `${video.bvid}:p${video.page}:${video.cid}`,
    transcript_sha256: await hash({ video, cues }),
  };
}
export function cacheKey(context, model = MODEL, promptVersion = PROMPT_VERSION) {
  return `${context.video_key}:${context.transcript_sha256}:${model}:${promptVersion}`;
}
function exactKeys(value, expected) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...expected].sort().join("|")
  );
}
// Normalized cues are sorted by start and rounded to milliseconds. Sweep their
// union so nested/overlapping subtitles neither inflate coverage nor invent gaps.
export function subtitleReviewReason(cues, first, last) {
  if (!Array.isArray(cues) || !isId(first) || !isId(last) || first > last || last > cues.length) {
    return undefined;
  }
  const start = Math.round(cues[first - 1].from * 1000);
  let end = start;
  let uncovered = 0;
  let longest = 0;
  for (let index = first - 1; index < last; index++) {
    const cue = cues[index];
    const gap = Math.max(0, Math.round(cue.from * 1000) - end);
    longest = Math.max(longest, gap);
    uncovered += gap;
    end = Math.max(end, Math.round(cue.to * 1000));
  }
  if (longest >= 8000) {
    return "gap";
  }
  const duration = end - start;
  return duration >= 15000 && uncovered * 2 > duration ? "sparse" : undefined;
}

export function validateLabels(context, labels) {
  assert(
    exactKeys(labels, ["video_key", "transcript_sha256", "summary", "segments"]),
    "OUTPUT",
    "模型返回字段与约定不一致。",
  );
  assert(
    labels.video_key === context.video_key &&
      labels.transcript_sha256 === context.transcript_sha256,
    "BINDING",
    "标记与本次视频字幕不匹配。",
  );
  assert(
    typeof labels.summary === "string" &&
      labels.summary.length <= 4000 &&
      Array.isArray(labels.segments) &&
      labels.segments.length <= 50,
    "OUTPUT",
    "广告结果格式异常。",
  );
  let previous = 0;
  const segments = labels.segments.map((segment) => {
    assert(
      exactKeys(segment, ["start_id", "end_id", "brand", "confidence", "reason", "evidence_ids"]),
      "OUTPUT",
      "广告段字段异常。",
    );
    const { start_id: first, end_id: last, confidence, evidence_ids: evidence } = segment;
    assert(
      isId(first) && isId(last) && first <= last && last <= context.cues.length,
      "OUTPUT",
      "广告字幕编号越界。",
    );
    assert(isNumber(confidence) && confidence >= 0 && confidence <= 1, "OUTPUT", "广告评分异常。");
    assert(
      typeof segment.brand === "string" &&
        segment.brand.trim() &&
        segment.brand.length <= 200 &&
        typeof segment.reason === "string" &&
        segment.reason.trim() &&
        segment.reason.length <= 2000,
      "OUTPUT",
      "广告品牌或理由异常。",
    );
    assert(
      Array.isArray(evidence) &&
        evidence.length <= 50 &&
        evidence.every((i) => isId(i) && i >= first && i <= last),
      "OUTPUT",
      "广告证据须来自对应字幕区间。",
    );
    const start = context.cues[first - 1].from;
    const end = Math.max(...context.cues.slice(first - 1, last).map((cue) => cue.to));
    assert(
      start >= previous && start < end && end <= context.video.duration,
      "OUTPUT",
      "广告时间段发生重叠或越界。",
    );
    previous = end;
    const reviewReason = subtitleReviewReason(context.cues, first, last);
    return {
      ...segment,
      ...(reviewReason ? { reviewReason } : {}),
      start,
      end,
      evidence_ids: [...new Set(evidence)],
      evidence: [...new Set(evidence)].slice(0, 10).map((i) => context.cues[i - 1]),
    };
  });
  return { summary: labels.summary, segments };
}

// Outline mode splits the whole video into readable sections while the ad blocks are
// reported separately. Sections must stay ordered and may not overlap each other or any ad
// block; gaps are tolerated because a model that skips a cue must not void the whole
// analysis, and the panel simply renders the covered ranges.
export function validateOutlineSections(context, sections, adSegments = []) {
  assert(
    Array.isArray(sections) && sections.length > 0 && sections.length <= 200,
    "OUTPUT",
    "分段提纲数量异常。",
  );
  const adRanges = adSegments.map((segment) => [segment.start_id, segment.end_id]);
  let previousId = 0;
  let previousEnd = 0;
  return sections.map((section) => {
    assert(
      exactKeys(section, ["start", "end", "title", "summary"]),
      "OUTPUT",
      "分段提纲字段异常。",
    );
    const { start: first, end: last } = section;
    assert(
      isId(first) && isId(last) && first <= last && last <= context.cues.length,
      "OUTPUT",
      "分段提纲字幕编号越界。",
    );
    assert(first > previousId, "OUTPUT", "分段提纲发生重叠或顺序错乱。");
    assert(
      typeof section.title === "string" &&
        section.title.trim() &&
        section.title.length <= 120 &&
        typeof section.summary === "string" &&
        section.summary.trim() &&
        section.summary.length <= 1000,
      "OUTPUT",
      "分段提纲的标题或摘要异常。",
    );
    assert(
      adRanges.every(([adFirst, adLast]) => last < adFirst || first > adLast),
      "OUTPUT",
      "广告区间不应同时出现在分段提纲里。",
    );
    const start = context.cues[first - 1].from;
    const end = Math.max(...context.cues.slice(first - 1, last).map((cue) => cue.to));
    assert(
      start >= previousEnd && start < end && end <= context.video.duration,
      "OUTPUT",
      "分段提纲的时间段发生重叠或越界。",
    );
    previousId = last;
    previousEnd = end;
    return {
      start_id: first,
      end_id: last,
      start,
      end,
      title: section.title,
      summary: section.summary,
    };
  });
}
export function parseOutput(text) {
  assert(typeof text === "string" && text.trim(), "OUTPUT", "模型返回了空结果，请手动重试。");
  try {
    return JSON.parse(text.trim());
  } catch {
    throw new AppError("OUTPUT", "模型返回的 JSON 格式异常，本次用量已记录。");
  }
}
export function sharedOrigin(value) {
  if (!value) {
    return "";
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AppError("SETTINGS", "共享服务地址应为 HTTPS 公开域名。");
  }
  assert(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ["", "/"].includes(url.pathname) &&
      !url.port &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(url.hostname) &&
      !/^(?:\d+\.)+\d+$/.test(url.hostname) &&
      !/\.(local|localhost|internal)$/i.test(url.hostname),
    "SETTINGS",
    "请填写 HTTPS 公开域名根地址，例如 https://cache.example.com。",
  );
  return url.origin;
}
// OpenAI-compatible API base URLs keep their path (e.g. ".../v1" or ".../api/paas/v4").
// HTTPS is required; loopback HTTP is allowed for local model gateways.
export function apiBaseAddress(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new AppError("SETTINGS", "AI 服务地址应为 HTTPS 或本地 HTTP 地址。");
  }
  const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  assert(
    (url.protocol === "https:" || loopback) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.length <= 200,
    "SETTINGS",
    "请填写 HTTPS（或本地 localhost）服务地址，例如 https://api.example.com。",
  );
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
// Chrome match patterns ignore ports, so a custom gateway's optional host permission
// is keyed by protocol//hostname (e.g. http://127.0.0.1:3010 -> "http://127.0.0.1/*").
export function apiOriginPattern(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl ?? "").trim());
  } catch {
    throw new AppError("SETTINGS", "AI 服务地址格式异常。");
  }
  return `${url.protocol}//${url.hostname}/*`;
}
function cleanList(value, maxItems, maxLength) {
  assert(Array.isArray(value), "SETTINGS", "过滤名单格式异常。");
  const seen = new Set();
  const result = [];
  for (const raw of value) {
    if (typeof raw !== "string") {
      throw new AppError("SETTINGS", "过滤名单只能包含文本条目。");
    }
    const item = raw.trim();
    if (!item) {
      continue;
    }
    if (item.length > maxLength) {
      throw new AppError("SETTINGS", "过滤条目过长。");
    }
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  assert(result.length <= maxItems, "SETTINGS", "过滤名单条目过多。");
  return result;
}
export function migrateSharedSettings(input = {}, version = 0) {
  // Installs created before the online defaults existed have no server stored at all.
  if (version < 1 && !input.sharedBaseUrl) {
    return validateSettings({
      ...input,
      sharedBaseUrl: DEFAULT_SHARED_URL,
      sharedRead: true,
      sharedUpload: true,
    });
  }
  // Later builds shipped a built-in host that has since been retired. Move those to the
  // current default, but never rewrite a domain the user entered themselves.
  const stored = String(input.sharedBaseUrl ?? "").trim();
  if (RETIRED_SHARED_URLS.some((retired) => retired === stored.replace(/\/+$/, ""))) {
    return validateSettings({ ...input, sharedBaseUrl: DEFAULT_SHARED_URL });
  }
  return validateSettings(input);
}

export function validateSettings(input = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...input };
  const settings = Object.fromEntries(
    Object.keys(DEFAULT_SETTINGS).map((key) => [key, merged[key]]),
  );
  for (const key of [
    "consent",
    "autoAnalyze",
    "autoSkip",
    "outlineEnabled",
    "sharedRead",
    "sharedUpload",
    "autoUpload",
    "asrEnabled",
    "shortVideoExempt",
    "filterEnabled",
    "danmakuSkip",
  ]) {
    assert(typeof settings[key] === "boolean", "SETTINGS", "设置项类型异常。");
  }
  assert(
    isNumber(settings.confidenceThreshold) &&
      settings.confidenceThreshold >= 0.75 &&
      settings.confidenceThreshold <= 1,
    "SETTINGS",
    "自动跳过阈值应介于 0.75 和 1 之间。",
  );
  settings.sharedBaseUrl = sharedOrigin(settings.sharedBaseUrl);
  assert(modelSource(settings.asrModelSource), "SETTINGS", "请选择内置的模型下载源。");
  // Persist the canonical id so a renamed brand does not leave the old value behind.
  settings.asrModelSource = canonicalModelSourceId(settings.asrModelSource);
  assert(
    [1, 2, 4, 6, 8].includes(settings.asrConcurrency),
    "SETTINGS",
    "本地转写并发可选1、2、4、6、8。",
  );
  assert(
    Number.isFinite(settings.shortVideoMinutes) &&
      settings.shortVideoMinutes >= 0 &&
      settings.shortVideoMinutes <= 180,
    "SETTINGS",
    "豁免时长应为0至180分钟，可填写小数。",
  );
  assert(!settings.autoAnalyze || settings.consent, "SETTINGS", "自动分析需要先确认字幕发送授权。");
  // N days to keep cached subtitle transcripts locally before automatic cleanup.
  // 0 disables cleanup (keep until manually cleared); 1–365 are valid windows.
  assert(
    Number.isInteger(settings.transcriptRetentionDays) &&
      settings.transcriptRetentionDays >= 0 &&
      settings.transcriptRetentionDays <= 365,
    "SETTINGS",
    "字幕缓存保留天数应为0至365的整数（0 表示不自动清理）。",
  );
  // Custom provider: keep the OpenAI-compatible base URL and model name well-formed.
  settings.apiBaseUrl = apiBaseAddress(settings.apiBaseUrl || DEFAULT_API_BASE_URL);
  assert(
    typeof settings.apiProvider === "string" && settings.apiProvider.length <= 40,
    "SETTINGS",
    "服务商标识异常。",
  );
  assert(
    typeof settings.apiModel === "string" &&
      settings.apiModel.trim().length > 0 &&
      settings.apiModel.length <= 200 &&
      !/\s/.test(settings.apiModel),
    "SETTINGS",
    "模型名称应为不含空格的字符串，例如 your-model-name。",
  );
  // Local UP/tag filter lists: trim, drop blanks, bound count and length.
  settings.filterUploaders = cleanList(settings.filterUploaders, 200, 60);
  settings.filterTags = cleanList(settings.filterTags, 200, 60);
  assert(
    !(settings.sharedRead || settings.sharedUpload) || settings.sharedBaseUrl,
    "SETTINGS",
    "共享功能需要配置公开服务域名。",
  );
  return { ...settings };
}
export function usageCost(raw, timestamp = Date.now()) {
  assert(
    raw &&
      Number.isSafeInteger(raw.prompt_tokens) &&
      raw.prompt_tokens >= 0 &&
      Number.isSafeInteger(raw.completion_tokens) &&
      raw.completion_tokens >= 0,
    "USAGE",
    "API 用量格式异常。",
  );
  const hit = raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? 0;
  const miss = raw.prompt_cache_miss_tokens ?? raw.prompt_tokens - hit;
  assert(
    Number.isSafeInteger(hit) &&
      hit >= 0 &&
      Number.isSafeInteger(miss) &&
      miss >= 0 &&
      hit + miss === raw.prompt_tokens,
    "USAGE",
    "API 缓存用量与总数不一致。",
  );
  const output = raw.completion_tokens;
  const calculate = (rates) =>
    Number(((hit * rates.hit + miss * rates.miss + output * rates.output) / 1e6).toFixed(8));
  return selectUsagePrice(
    {
      promptTokens: raw.prompt_tokens,
      outputTokens: output,
      cacheHit: hit,
      cacheMiss: miss,
      offPeakCny: calculate(PRICING.offPeak),
      peakCny: calculate(PRICING.peak),
      asOf: PRICING.asOf,
      cacheBasis:
        raw.prompt_cache_hit_tokens !== undefined ||
        raw.prompt_tokens_details?.cached_tokens !== undefined
          ? "measured"
          : "all-miss-estimate",
    },
    timestamp,
  );
}
export function publicRecord(record, source = record.source) {
  return {
    key: record.key,
    video: record.video,
    video_key: record.video_key,
    transcript_sha256: record.transcript_sha256,
    source,
    sharedSource: ["shared", "shared-cache"].includes(record.source),
    manual: Boolean(record.manual),
    feedbackAvailable: Boolean(record.manual && record.reportOriginal),
    summary: record.summary,
    segments: record.segments,
    // Outline mode only: the whole-video section list. Absent for ad-only records.
    sections: record.sections || [],
    topic: record.topic || "",
    model: record.model,
    promptVersion: record.promptVersion,
    createdAt: record.createdAt,
    cueCount: record.cueCount,
    usage:
      record.usage && Object.hasOwn(record.usage, "costCny")
        ? record.usage
        : selectUsagePrice(record.usage, record.createdAt, "record-created"),
    elapsedMs: record.elapsedMs,
  };
}
// Compact on-disk record format (v2). The full record carries a lot of
// redundancy: `labels` duplicates `summary`/`segments`, validated segments embed
// the full cue objects in `evidence`, and `video` repeats the transcript hash in
// its key. Persisting that wastes space and bloats upload/download payloads.
// `compactRecord` keeps only what is needed to serve the marker again, and
// `expandRecord` rebuilds the full in-memory shape on read so every consumer
// (view, timeline, upload, edit) keeps working unchanged.
export function compactRecord(record) {
  const video = record.video || {};
  const segments = (record.segments || []).map((segment) => {
    const out = {
      start_id: segment.start_id,
      end_id: segment.end_id,
      start: segment.start,
      end: segment.end,
      brand: segment.brand,
      confidence: segment.confidence,
      reason: segment.reason,
      evidence_ids: Array.isArray(segment.evidence_ids) ? [...segment.evidence_ids] : [],
    };
    if (segment.manual) {
      out.manual = true;
    }
    return out;
  });
  const compact = {
    v: 2,
    key: record.key,
    // BP is the BV+page handle the fast server lookup keys on; stored once so the
    // DB can index it without recomputing from the full key string.
    bp: `${video.bvid}:p${video.page}`,
    video: {
      bvid: video.bvid,
      page: video.page,
      cid: video.cid,
      duration: video.duration,
      title: video.title,
      part: video.part,
    },
    transcript_sha256: record.transcript_sha256,
    cueCount: record.cueCount,
    summary: record.summary || "",
    topic: record.topic || "",
    segments,
    model: record.model,
    promptVersion: record.promptVersion,
    createdAt: record.createdAt,
    source: record.source,
    elapsedMs: record.elapsedMs || 0,
  };
  if (record.reportOriginal) {
    compact.reportOriginal = { ...record.reportOriginal };
  }
  if (record.manual) {
    compact.manual = true;
    compact.editedAt = record.editedAt;
  }
  // Sections are outline-mode only; ad-only records leave the key out entirely so their
  // stored shape stays byte-identical to the previous release.
  if (Array.isArray(record.sections) && record.sections.length) {
    compact.sections = record.sections.map((section) => ({
      start_id: section.start_id,
      end_id: section.end_id,
      start: section.start,
      end: section.end,
      title: section.title,
      summary: section.summary,
    }));
  }
  if (record.usage) {
    compact.usage = record.usage;
  }
  return compact;
}
export function expandRecord(row) {
  if (!row || row.v !== 2) {
    // Legacy rows (version 1) are already full-shape; pass through untouched.
    return row;
  }
  const video = { ...row.video };
  const video_key = `${video.bvid}:p${video.page}:${video.cid}`;
  const storedSegments = row.segments || [];
  const segments = storedSegments.map((segment) => ({
    start_id: segment.start_id,
    end_id: segment.end_id,
    brand: segment.brand,
    confidence: segment.confidence,
    reason: segment.reason,
    evidence_ids: Array.isArray(segment.evidence_ids) ? [...segment.evidence_ids] : [],
    start: segment.start,
    end: segment.end,
    // Evidence cue bodies are intentionally not persisted; uploads rebuild from
    // the current transcript, and views never need the historical cue text.
    evidence: [],
    ...(segment.manual ? { manual: true } : {}),
  }));
  const labels = {
    video_key,
    transcript_sha256: row.transcript_sha256,
    summary: row.summary || "",
    segments: storedSegments.map((segment) => ({
      start_id: segment.start_id,
      end_id: segment.end_id,
      brand: segment.brand,
      confidence: segment.confidence,
      reason: segment.reason,
      evidence_ids: Array.isArray(segment.evidence_ids) ? [...segment.evidence_ids] : [],
    })),
  };
  return {
    key: row.key,
    version: 1,
    video,
    video_key,
    transcript_sha256: row.transcript_sha256,
    cueCount: row.cueCount,
    labels,
    summary: row.summary || "",
    segments,
    sections: Array.isArray(row.sections) ? row.sections.map((section) => ({ ...section })) : [],
    topic: row.topic || "",
    model: row.model,
    promptVersion: row.promptVersion,
    createdAt: row.createdAt,
    source: row.source,
    usage: row.usage ?? null,
    elapsedMs: row.elapsedMs || 0,
    ...(row.reportOriginal ? { reportOriginal: { ...row.reportOriginal } } : {}),
    ...(row.manual ? { manual: true, editedAt: row.editedAt } : {}),
  };
}
export function safeError(error) {
  return {
    code: error instanceof AppError ? error.code : "INTERNAL",
    message: error instanceof AppError ? error.message : "操作暂未完成，请重试或查看扩展错误日志。",
  };
}
