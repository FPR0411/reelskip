(() => {
  "use strict";
  const api = {
    parse(value) {
      try {
        const url = new URL(value);
        const video = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})\/?$/);
        if (url.protocol !== "https:" || url.hostname !== "www.bilibili.com") {
          return null;
        }
        if (video) {
          const page = Number(url.searchParams.get("p") || 1);
          return Number.isSafeInteger(page) && page > 0 && page <= 1000
            ? { kind: "video", bvid: video[1], page, route: `${video[1]}:p${page}` }
            : null;
        }
        if (/^\/list\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
          const bvid = url.searchParams.get("bvid");
          const oid = Number(url.searchParams.get("oid"));
          return /^BV[0-9A-Za-z]{10}$/.test(bvid || "") && Number.isSafeInteger(oid) && oid > 0
            ? { kind: "list", bvid, oid, route: `list:${bvid}:${oid}` }
            : null;
        }
        const episode = url.pathname.match(/^\/bangumi\/play\/ep([1-9]\d*)\/?$/);
        if (episode) {
          const episodeId = Number(episode[1]);
          return Number.isSafeInteger(episodeId) && episodeId > 0
            ? { kind: "bangumi", episodeId, route: `bangumi:ep${episodeId}` }
            : null;
        }
        return null;
      } catch {
        return null;
      }
    },
    stamp(value) {
      return `${String(Math.floor(value / 60)).padStart(2, "0")}:${(value % 60).toFixed(1).padStart(4, "0")}`;
    },
    matches(record, ref, duration) {
      return Boolean(
        record &&
        ref &&
        record.video?.bvid === ref.bvid &&
        record.video.page === ref.page &&
        Number.isFinite(duration) &&
        duration > 0 &&
        Math.abs(record.video.duration - duration) <= 2,
      );
    },
    at(segments, time, ignored = new Set()) {
      return segments.find(
        (segment, index) => !ignored.has(index) && time >= segment.start && time < segment.end,
      );
    },
    review(record, segment, threshold = 0.9) {
      if (!segment.manual && segment.reviewReason === "gap") {
        return "字幕空档达到 8 秒，请先试听";
      }
      if (!segment.manual && segment.reviewReason === "sparse") {
        return "字幕覆盖不足本段一半，请先试听";
      }
      if (!Number.isFinite(segment.confidence) || !(segment.confidence >= threshold)) {
        return `评分未达阈值 ${threshold}`;
      }
      const total = record.segments.reduce((sum, item) => sum + (item.end - item.start), 0);
      return total < record.video.duration * 0.5 ? "" : "广告总时长达到全片一半";
    },
    automatic(record, segment, threshold) {
      return !api.review(record, segment, threshold);
    },
    markerColor(record, segment, threshold) {
      if (segment.manual) {
        return "#079ed1";
      }
      return api.automatic(record, segment, threshold) ? "#f6bd60" : "#f6a817";
    },
    sourceLabel(source, model) {
      if (source === "deepseek" && model && model !== "deepseek-flash") {
        return model;
      }
      return (
        { "local-cache": "本地缓存", shared: "线上缓存", deepseek: model || "模型识别" }[source] ||
        "本地标记"
      );
    },
    subtitleLabel(source) {
      if (source?.startsWith("local-asr:")) {
        return "字幕：本机 SenseVoice 语音转写";
      }
      if (typeof source !== "string" || !source.startsWith("bilibili:")) {
        return "";
      }
      const code = source.slice("bilibili:".length);
      const language = code.replace(/^ai-/, "").split("-")[0];
      const label = { zh: "中文", en: "英文", ja: "日文", ko: "韩文" }[language] || language;
      return `字幕：${label}（${code.startsWith("ai-") ? "AI · " : ""}${code}）`;
    },
  };
  globalThis.ReelSkipPlayer = api;
})();
