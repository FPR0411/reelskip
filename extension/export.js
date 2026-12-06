(() => {
  "use strict";
  // Pure, dependency-free serialisers for transcripts and ad markers. Exposed as
  // globalThis.ReelSkipExport so classic content scripts, the popup and vm-based
  // tests can share one implementation without a bundler.

  function fail(code, message) {
    throw Object.assign(new Error(message), { code });
  }

  function pad(value, width = 2) {
    return String(Math.trunc(Math.abs(value))).padStart(width, "0");
  }

  // Seconds -> SRT / display timestamp. `comma` switches the millisecond separator.
  function stamp(seconds, { comma = true } = {}) {
    const total = Math.max(0, Number(seconds) || 0);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = Math.floor(total % 60);
    const millis = Math.round((total - Math.floor(total)) * 1000);
    const base = `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
    const tail = pad(millis, 3);
    return comma ? `${base},${tail}` : `${base}.${tail}`;
  }

  // Build an SRT body from cues: [{ from, to, content }]. Cues overlapping an ad
  // segment gain a leading "【广告】" tag so viewers can see why a range was cut.
  function cuesToSrt(cues, segments = []) {
    if (!Array.isArray(cues)) {
      fail("EXPORT", "字幕数据结构异常。");
    }
    const adAt = (from, to) => segments.some((segment) => from < segment.end && to > segment.start);
    return cues
      .map((cue, index) => {
        const from = Number(cue.from) || 0;
        const to = Number(cue.to) || 0;
        const text = String(cue.content ?? "").trim();
        const flag = adAt(from, to) ? "【广告】" : "";
        return `${index + 1}\n${stamp(from)} --> ${stamp(to)}\n${flag}${text}\n`;
      })
      .join("\n");
  }

  // Plain-text transcript: one line per cue, prefixed with a [mm:ss] stamp.
  function cuesToText(cues, segments = []) {
    if (!Array.isArray(cues)) {
      fail("EXPORT", "字幕数据结构异常。");
    }
    return cues
      .map((cue) => {
        const from = Number(cue.from) || 0;
        const to = Number(cue.to) || 0;
        const flag = segments.some((s) => from < s.end && to > s.start) ? "【广告】" : "";
        const minutes = pad(Math.floor(from / 60));
        const seconds = pad(Math.floor(from % 60));
        return `[${minutes}:${seconds}] ${flag}${String(cue.content ?? "").trim()}`;
      })
      .join("\n");
  }

  function csvCell(value) {
    const text = String(value ?? "");
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }

  // CSV of ad markers for spreadsheets: index, start, end, duration, brand, confidence, reason.
  function segmentsToCsv(segments) {
    if (!Array.isArray(segments)) {
      fail("EXPORT", "广告标记结构异常。");
    }
    const header = ["序号", "开始(秒)", "结束(秒)", "时长(秒)", "品牌", "置信度", "理由"];
    const rows = segments.map((segment, index) => {
      const start = Number(segment.start) || 0;
      const end = Number(segment.end) || 0;
      return [
        index + 1,
        start.toFixed(2),
        end.toFixed(2),
        Math.max(0, end - start).toFixed(2),
        segment.brand,
        Number(segment.confidence ?? 0).toFixed(2),
        segment.reason,
      ].map(csvCell);
    });
    return [header.map(csvCell).join(","), ...rows.map((row) => row.join(","))].join("\n");
  }

  // CSV of outline sections for spreadsheets: index, start, end, title, summary.
  function sectionsToCsv(sections) {
    if (!Array.isArray(sections)) {
      fail("EXPORT", "分段提纲结构异常。");
    }
    const header = ["序号", "开始(秒)", "结束(秒)", "标题", "摘要"];
    const rows = sections.map((section, index) => {
      const start = Number(section.start) || 0;
      const end = Number(section.end) || 0;
      return [index + 1, start.toFixed(2), end.toFixed(2), section.title, section.summary].map(
        csvCell,
      );
    });
    return [header.map(csvCell).join(","), ...rows.map((row) => row.join(","))].join("\n");
  }

  // Structured JSON document bundling video meta, markers and (optionally) the transcript.
  // `now` (a Date or ms timestamp) is only included when supplied, keeping output deterministic.
  function buildExport(record, { cues = null, now = null } = {}) {
    if (!record) {
      fail("EXPORT", "暂无可导出的标记。");
    }
    const document = {
      generator: "ReelSkip",
      ...(now ? { exported_at: new Date(now).toISOString() } : {}),
      video: record.video,
      model: record.model,
      topic: record.topic || "",
      summary: record.summary || "",
      segments: (record.segments || []).map((segment) => ({
        start: segment.start,
        end: segment.end,
        brand: segment.brand,
        confidence: segment.confidence,
        reason: segment.reason,
      })),
    };
    // Outline mode adds a section list; ad-only records keep the original document shape.
    if (Array.isArray(record.sections) && record.sections.length) {
      document.sections = record.sections.map((section) => ({
        start: section.start,
        end: section.end,
        title: section.title,
        summary: section.summary,
      }));
    }
    if (Array.isArray(cues)) {
      document.transcript = cues.map((cue) => ({
        from: cue.from,
        to: cue.to,
        content: cue.content,
      }));
    }
    return document;
  }

  globalThis.ReelSkipExport = {
    stamp,
    cuesToSrt,
    cuesToText,
    segmentsToCsv,
    sectionsToCsv,
    buildExport,
  };
})();
