import { createHash } from "node:crypto";

const OPTIONAL_EVIDENCE_PROMPT_VERSIONS = new Set([
  "ad-cues-v3-pipe",
  "ad-cues-v4-topic",
  "ad-cues-v5-obvious",
  "ad-cues-v6-json",
  "ad-cues-v7-json",
  // Outline analyses also run through the JSON protocol, so their ad labels carry
  // no evidence cue bodies either.
  "outline-v1-json",
]);
const ACCEPTED_PROMPT_VERSIONS = new Set([
  "ad-cues-v1",
  "ad-cues-v2-compact",
  ...OPTIONAL_EVIDENCE_PROMPT_VERSIONS,
]);

// Outline analyses ship a section list on top of the ad labels. Keeping it a
// separate prompt version means ad-only payloads stay byte-identical to the
// records already in the cache.
export const OUTLINE_PROMPT_VERSION = "outline-v1-json";
const CANDIDATE_KEYS = [
  "schema_version",
  "video",
  "transcript_sha256",
  "model",
  "prompt_version",
  "labels",
  "segments",
];
const OUTLINE_KEYS = [...CANDIDATE_KEYS, "topic", "sections"];
const SECTION_KEYS = ["start", "end", "title", "summary"];
export const MAX_VIDEO_BATCH_SIZE = 10;
// Section text is the only unbounded part of an outline payload, so it gets an
// explicit budget that keeps a full record far below MAX_BODY_BYTES.
const MAX_SECTIONS = 100;
const MAX_SECTION_TEXT = 24000;

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function requireValue(condition, message) {
  if (!condition) {
    throw new HttpError(400, "INVALID_INPUT", message);
  }
}

function exactKeys(value, keys) {
  requireValue(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).sort().join("|") === [...keys].sort().join("|"),
    "请求字段与共享协议不一致。",
  );
}

function text(value, limit, allowEmpty = false) {
  return typeof value === "string" && value.length <= limit && (allowEmpty || value.trim());
}

function positiveInteger(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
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

export function payloadHash(value) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function validateIdentity(value) {
  requireValue(
    typeof value.bvid === "string" && /^BV[0-9A-Za-z]{10}$/.test(value.bvid),
    "BV 号格式异常。",
  );
  requireValue(
    positiveInteger(value.page, 1000) && positiveInteger(value.cid),
    "分 P 或 CID 异常。",
  );
  requireValue(
    typeof value.transcript_sha256 === "string" && /^[a-f0-9]{64}$/.test(value.transcript_sha256),
    "字幕指纹格式异常。",
  );
  requireValue(
    text(value.model, 200) &&
      !/\s/u.test(value.model) &&
      [...value.model].every((char) => char.codePointAt(0) > 31 && char.codePointAt(0) !== 127) &&
      ACCEPTED_PROMPT_VERSIONS.has(value.prompt_version),
    "模型或提示词版本异常。",
  );
}

export function cacheIdentity(value) {
  return `${value.bvid}:p${value.page}:${value.cid}:${value.transcript_sha256}:${value.model}:${value.prompt_version}`;
}

export function validateQuery(searchParams) {
  const keys = ["bvid", "page", "cid", "transcript_sha256", "model", "prompt_version"];
  requireValue(
    searchParams.size === keys.length && keys.every((key) => searchParams.getAll(key).length === 1),
    "查询参数异常。",
  );
  const query = Object.fromEntries(searchParams);
  requireValue(/^[1-9]\d*$/.test(query.page) && /^[1-9]\d*$/.test(query.cid), "视频编号格式异常。");
  query.page = Number(query.page);
  query.cid = Number(query.cid);
  validateIdentity(query);
  return cacheIdentity(query);
}

// Validate the lightweight BV-only lookup (fast path) that does not need a transcript hash.
export function validateVideoQuery(searchParams) {
  requireValue(
    searchParams.size === 2 &&
      searchParams.getAll("bvid").length === 1 &&
      searchParams.getAll("page").length === 1,
    "查询参数异常。",
  );
  const bvid = searchParams.get("bvid");
  const page = searchParams.get("page");
  requireValue(/^BV[0-9A-Za-z]{10}$/.test(bvid || ""), "BV 号格式异常。");
  requireValue(/^[1-9]\d*$/.test(page || "") && Number(page) <= 1000, "分 P 异常。");
  return { bvid, page: Number(page) };
}

export function validateVideoBatch(body) {
  exactKeys(body, ["videos"]);
  requireValue(
    Array.isArray(body.videos) &&
      body.videos.length > 0 &&
      body.videos.length <= MAX_VIDEO_BATCH_SIZE,
    `批量视频数量应为 1–${MAX_VIDEO_BATCH_SIZE}。`,
  );
  const videos = body.videos.map((video) => {
    exactKeys(video, ["bvid", "page"]);
    requireValue(
      typeof video.bvid === "string" && /^BV[0-9A-Za-z]{10}$/.test(video.bvid),
      "BV 号格式异常。",
    );
    requireValue(positiveInteger(video.page, 1000), "分 P 异常。");
    return { bvid: video.bvid, page: video.page };
  });
  const keys = new Set(videos.map((video) => `${video.bvid}:p${video.page}`));
  requireValue(keys.size === videos.length, "批量视频不应包含重复项。");
  return videos;
}

export function validateReport(body, idempotencyKey) {
  exactKeys(body, ["original", "candidate"]);
  const keys = ["bvid", "page", "cid", "transcript_sha256", "model", "prompt_version"];
  exactKeys(body.original, keys);
  validateIdentity(body.original);
  requireValue(payloadHash(body) === idempotencyKey, "报告指纹与内容不一致。");
  const candidateKey = validateCandidate(body.candidate, payloadHash(body.candidate));
  const video = body.candidate.video;
  requireValue(
    ["bvid", "page", "cid"].every((key) => video[key] === body.original[key]) &&
      body.candidate.transcript_sha256 === body.original.transcript_sha256,
    "纠错候选必须属于同一视频分P和字幕版本。",
  );
  return { originalKey: cacheIdentity(body.original), candidateKey };
}

export function validateCandidate(payload, idempotencyKey) {
  // Two shapes share one endpoint: ad-only payloads (unchanged since v1) and
  // outline payloads that add topic + sections. Anything else is rejected.
  const outline = payload?.prompt_version === OUTLINE_PROMPT_VERSION;
  exactKeys(payload, outline ? OUTLINE_KEYS : CANDIDATE_KEYS);
  requireValue(payload.schema_version === 1, "协议版本异常。");
  exactKeys(payload.video, ["bvid", "page", "cid", "duration", "title", "part"]);
  const { video, labels, segments } = payload;
  const identity = {
    ...video,
    transcript_sha256: payload.transcript_sha256,
    model: payload.model,
    prompt_version: payload.prompt_version,
  };
  validateIdentity(identity);
  requireValue(
    Number.isFinite(video.duration) && video.duration > 0 && video.duration <= 86400,
    "视频时长异常。",
  );
  requireValue(text(video.title, 500, true) && text(video.part, 500, true), "标题格式异常。");
  exactKeys(labels, ["video_key", "transcript_sha256", "summary", "segments"]);
  requireValue(
    labels.video_key === `${video.bvid}:p${video.page}:${video.cid}` &&
      labels.transcript_sha256 === payload.transcript_sha256,
    "视频或字幕绑定不一致。",
  );
  requireValue(text(labels.summary, 4000, true), "识别总结异常。");
  requireValue(
    Array.isArray(labels.segments) &&
      labels.segments.length <= 50 &&
      Array.isArray(segments) &&
      segments.length === labels.segments.length,
    "广告区间数量异常。",
  );
  const labelKeys = ["start_id", "end_id", "brand", "confidence", "reason", "evidence_ids"];
  let previousId = 0;
  let previousEnd = 0;
  for (const [index, label] of labels.segments.entries()) {
    exactKeys(label, labelKeys);
    const segment = segments[index];
    exactKeys(segment, [...labelKeys, "start", "end", "evidence"]);
    requireValue(
      positiveInteger(label.start_id, 10000) &&
        positiveInteger(label.end_id, 10000) &&
        label.start_id > previousId &&
        label.start_id <= label.end_id,
      "广告字幕编号异常或重叠。",
    );
    requireValue(text(label.brand, 200) && text(label.reason, 2000), "品牌或理由异常。");
    requireValue(
      Number.isFinite(label.confidence) && label.confidence >= 0 && label.confidence <= 1,
      "广告评分异常。",
    );
    requireValue(
      Number.isFinite(segment.start) &&
        Number.isFinite(segment.end) &&
        segment.start >= previousEnd &&
        segment.start < segment.end &&
        segment.end <= video.duration,
      "广告时间异常或重叠。",
    );
    requireValue(
      Array.isArray(label.evidence_ids) &&
        (OPTIONAL_EVIDENCE_PROMPT_VERSIONS.has(payload.prompt_version) ||
          label.evidence_ids.length > 0) &&
        label.evidence_ids.length <= 50 &&
        label.evidence_ids.every(
          (id) => positiveInteger(id) && id >= label.start_id && id <= label.end_id,
        ),
      "证据编号异常。",
    );
    requireValue(
      labelKeys
        .filter((key) => key !== "evidence_ids")
        .every((key) => label[key] === segment[key]) &&
        Array.isArray(segment.evidence_ids) &&
        segment.evidence_ids.length === label.evidence_ids.length &&
        segment.evidence_ids.every((id, evidenceIndex) => id === label.evidence_ids[evidenceIndex]),
      "区间与原始标记不一致。",
    );
    const expectedEvidence = [...new Set(label.evidence_ids)].slice(0, 10);
    // Evidence cue bodies are optional: the server never stores transcript text, so
    // uploads may legitimately carry an empty evidence array (only evidence_ids).
    // When bodies are present they must match the deduped ids exactly.
    requireValue(
      Array.isArray(segment.evidence) &&
        (segment.evidence.length === 0 || segment.evidence.length === expectedEvidence.length),
      "证据数量异常。",
    );
    for (const [evidenceIndex, evidence] of segment.evidence.entries()) {
      exactKeys(evidence, ["id", "from", "to", "content"]);
      requireValue(evidence.id === expectedEvidence[evidenceIndex], "证据与编号不一致。");
      requireValue(
        Number.isFinite(evidence.from) &&
          Number.isFinite(evidence.to) &&
          evidence.from >= segment.start &&
          evidence.from < evidence.to &&
          evidence.to <= segment.end,
        "证据时间越界。",
      );
      requireValue(text(evidence.content, 500), "证据文本异常。");
    }
    previousId = label.end_id;
    previousEnd = segment.end;
  }
  if (outline) {
    requireValue(text(payload.topic, 4000, true), "视频主题异常。");
    validateSections(payload.sections, segments, video.duration);
  }
  requireValue(
    typeof idempotencyKey === "string" &&
      /^[a-f0-9]{64}$/.test(idempotencyKey) &&
      payloadHash(payload) === idempotencyKey,
    "Idempotency-Key 应为请求体的 canonical JSON SHA-256。",
  );
  return cacheIdentity(identity);
}

// Sections are stored as absolute seconds plus their text, so a client without the
// transcript can still render the outline straight from the by-video fast path.
function validateSections(sections, adSegments, duration) {
  requireValue(Array.isArray(sections) && sections.length <= MAX_SECTIONS, "分段提纲数量异常。");
  let previousEnd = 0;
  let characters = 0;
  for (const section of sections) {
    exactKeys(section, SECTION_KEYS);
    requireValue(text(section.title, 200) && text(section.summary, 2000), "分段提纲文本异常。");
    characters += section.title.length + section.summary.length;
    requireValue(
      Number.isFinite(section.start) &&
        Number.isFinite(section.end) &&
        section.start >= previousEnd &&
        section.start < section.end &&
        section.end <= duration,
      "分段提纲时间异常或重叠。",
    );
    // Ad breaks are reported in their own list; a section that covers one would
    // render the same span twice in the player.
    requireValue(
      adSegments.every((segment) => section.end <= segment.start || section.start >= segment.end),
      "分段提纲不应包含广告区间。",
    );
    previousEnd = section.end;
  }
  requireValue(characters <= MAX_SECTION_TEXT, "分段提纲文本超过上限。");
}
