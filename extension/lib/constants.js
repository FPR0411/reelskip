export const MODEL = "deepseek-flash";
export const BUILD_VERSION = "0.1.6.1";
export const SETTINGS_VERSION = 7;
export const DEFAULT_SHARED_URL = "https://reelskip.stackferry.xyz";
// Hosts that earlier builds shipped as the built-in service. None of them answers
// any more, so an install still pointing at one is moved to DEFAULT_SHARED_URL on
// upgrade. A domain the user typed themselves is never rewritten.
export const RETIRED_SHARED_URLS = Object.freeze([
  "https://reelskip.example.com",
  "https://biliskipad.bakapiano.com",
  "https://biliadskip.example.com",
  "https://skipad.stackferry.xyz",
]);
export const DEFAULT_API_BASE_URL = "https://api.deepseek.com";
export const PROMPT_VERSION = "ad-cues-v7-json";
// Outline mode answers with one JSON that carries the whole-video sections plus the ads.
// It keeps its own prompt version, so ad-only and outline results cache side by side and
// neither mode invalidates the other's stored records.
export const OUTLINE_PROMPT_VERSION = "outline-v1-json";
export function activePromptVersion(settings) {
  return settings?.outlineEnabled ? OUTLINE_PROMPT_VERSION : PROMPT_VERSION;
}
export const SCHEMA_VERSION = 1;
export const MAX_BYTES = 4 * 1024 * 1024;
export const MAX_AUTO_ANALYSIS_CHARACTERS = 120000;
export const LONG_VIDEO_CONFIRM_SECONDS = 40 * 60;
export const DEFAULT_SETTINGS = Object.freeze({
  consent: false,
  autoAnalyze: false,
  autoSkip: false,
  // Off: ads only. On: a section-by-section outline of the whole video, with the ads
  // reported separately and skipped exactly as before.
  outlineEnabled: false,
  apiProvider: "deepseek",
  apiBaseUrl: DEFAULT_API_BASE_URL,
  apiModel: MODEL,
  filterEnabled: false,
  filterUploaders: [],
  filterTags: [],
  danmakuSkip: true,
  asrEnabled: false,
  asrModelSource: "hf-mirror",
  asrConcurrency: 2,
  shortVideoExempt: false,
  shortVideoMinutes: 3,
  confidenceThreshold: 0.9,
  transcriptRetentionDays: 7,
  sharedBaseUrl: DEFAULT_SHARED_URL,
  sharedRead: true,
  sharedUpload: true,
  autoUpload: true,
});
export const LABEL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["video_key", "transcript_sha256", "summary", "segments"],
  properties: {
    video_key: { type: "string" },
    transcript_sha256: { type: "string" },
    summary: { type: "string" },
    segments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["start_id", "end_id", "brand", "confidence", "reason", "evidence_ids"],
        properties: {
          start_id: { type: "integer", minimum: 1 },
          end_id: { type: "integer", minimum: 1 },
          brand: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
          evidence_ids: { type: "array", minItems: 0, items: { type: "integer", minimum: 1 } },
        },
      },
    },
  },
};
export { INSTRUCTIONS } from "./ad-instructions.js";
export { OUTLINE_INSTRUCTIONS } from "./outline-instructions.js";

// Price snapshot for the built-in DeepSeek endpoint. Custom providers bill on their own
// account, so usage cost is reported as a reference only when the default endpoint is used.
export const PRICING = Object.freeze({
  asOf: "2026-10-08",
  currency: "CNY",
  offPeak: { hit: 0.02, miss: 1, output: 4 },
  peak: { hit: 0.04, miss: 2, output: 8 },
});

// Known OpenAI-compatible endpoints offered as a convenience in the settings page.
// Selecting one only pre-fills Base URL and model; the user still supplies their own key.
export const API_PRESETS = Object.freeze([
  {
    id: "deepseek",
    label: "DeepSeek（默认）",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
  },
  {
    id: "deepseek-chat",
    label: "DeepSeek Chat",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
  },
  {
    id: "siliconflow",
    label: "硅基流动 SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-7B-Instruct",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.0-flash-001",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
  },
  {
    id: "custom",
    label: "自定义（OpenAI 兼容）",
    baseUrl: "",
    model: "",
  },
]);
