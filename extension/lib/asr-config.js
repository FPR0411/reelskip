export const ASR_VERSION = "sensevoice-int8-1.12.20-vad-04-12-cues-v2";
export const ASR_MODEL = Object.freeze({
  // Canonical upstream snapshot. Every download source serves this exact file, so the URL
  // doubles as the CacheStorage key: one entry no matter which mirror produced the bytes.
  url: "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx",
  bytes: 239233841,
  sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
});
export const ASR_MAX_AUDIO_BYTES = 64 * 1024 * 1024;
export const ASR_MODEL_SOURCES = Object.freeze([
  {
    id: "hf-mirror",
    label: "HF-Mirror 镜像",
    url: ASR_MODEL.url.replace("https://huggingface.co/", "https://hf-mirror.com/"),
    origins: ["https://hf-mirror.com/*", "https://*.hf.co/*", "https://*.huggingface.co/*"],
  },
  {
    id: "huggingface",
    label: "Hugging Face 原站",
    url: ASR_MODEL.url,
    origins: ["https://huggingface.co/*", "https://*.hf.co/*", "https://*.huggingface.co/*"],
  },
]);
// The project was renamed twice, so a browser that upgraded keeps the source id it
// saved earlier. Map those forward before validating: an unknown id must still fail,
// but a renamed one has to keep working instead of breaking the whole settings page.
// `reelskip` used to be a separate download source served by the project itself; that
// source is gone, so its saved id now resolves to the default mirror.
const LEGACY_MODEL_SOURCE_IDS = Object.freeze({
  biliskip: "hf-mirror",
  biliadskip: "hf-mirror",
  skipad: "hf-mirror",
});
export function canonicalModelSourceId(id) {
  return LEGACY_MODEL_SOURCE_IDS[id] ?? id;
}
export function modelSource(id) {
  const canonical = canonicalModelSourceId(id);
  return ASR_MODEL_SOURCES.find((source) => source.id === canonical);
}
export function allowedModelDownload(value, source) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) {
      return false;
    }
    if (url.href === source.url) {
      return true;
    }
    return url.hostname.endsWith(".hf.co") || url.hostname.endsWith(".huggingface.co");
  } catch {
    return false;
  }
}
export const ASR_MAX_SECONDS = 3600;
export function exemptVideo(video, settings) {
  return settings.shortVideoExempt && video.duration < settings.shortVideoMinutes * 60;
}
