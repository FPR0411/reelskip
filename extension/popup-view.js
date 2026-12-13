globalThis.ReelSkipPopup = function mountPopup({ root, background, command, openOptions }) {
  const $ = (id) => root.getElementById(id);
  const P = globalThis.ReelSkipPlayer;
  const actionNames = [
    "analyze",
    "refresh",
    "online",
    "toggle",
    "skip",
    "undo",
    "upload",
    "report",
    "edit",
  ];
  let active;
  let current;
  let sending = false;
  let polling = false;
  let epoch = 0;
  let recordRendered = "";
  let problem = "";
  let disposed = false;
  let editing = false;
  let draft = [];
  let transcriptOpen = false;
  let transcriptData = null;
  let transcriptRequest = 0;
  let editSession = 0;
  // A panel can outlive several SPA navigations. Ordinary polling must preserve
  // draft edits, but neither edits nor exported cues belong to the next record.
  function setCurrent(next) {
    if (
      current?.video?.route !== next?.video?.route ||
      current?.video?.cid !== next?.video?.cid ||
      current?.recordToken !== next?.recordToken
    ) {
      transcriptRequest++;
      transcriptOpen = false;
      transcriptData = null;
      $("transcript-list").replaceChildren();
      $("transcript-status").textContent = "";
      editSession++;
      editing = false;
      draft = [];
      $("correction-list").replaceChildren();
      $("correction-status").textContent = "";
      recordRendered = "";
    }
    current = next;
  }
  // Mirror timeline.js so the cards and the progress bar agree on colour meaning.
  const segmentColor = (segment) => {
    if (segment.manual) {
      return "#079ed1";
    }
    const confidence = Number(segment.confidence);
    return Number.isFinite(confidence) && confidence < 0.9 ? "#f6a817" : "#f6bd60";
  };
  const confidenceLabel = (segment) => {
    if (segment.manual) {
      return "人工";
    }
    const confidence = Number(segment.confidence);
    return Number.isFinite(confidence) && confidence < 0.9 ? "边界" : "高";
  };
  function download(filename, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const videoBase = () => current?.video?.bvid || "reelskip";

  async function page(action, index, extra) {
    let result;
    try {
      result = await command(active.tabId, {
        type: "REELSKIP_CONTROL",
        action,
        route: current?.video?.route,
        recordToken: current?.recordToken || "",
        index,
        ...(extra || {}),
      });
    } catch {
      throw new Error("请刷新 B站视频页，让播放器控制器加载后重试。");
    }
    if (!result?.ok) {
      throw new Error(result?.error?.message || "请重新加载扩展，再刷新 B站视频页。");
    }
    return result.data;
  }
  function renderRecords() {
    const token = current?.recordToken || "none";
    if (token === recordRendered) {
      return;
    }
    recordRendered = token;
    $("segments").replaceChildren();
    $("meter").replaceChildren();
    const record = current?.record;
    $("summary").textContent = record
      ? `广告标记 · ${record.segments.length} 段${record.topic ? " · " + record.topic : ""}`
      : "广告标记";
    if (!record) {
      return;
    }
    for (const [index, segment] of record.segments.entries()) {
      const color = segmentColor(segment);
      const mark = document.createElement("span");
      mark.className = "mark";
      mark.style.left = `${(segment.start / record.video.duration) * 100}%`;
      mark.style.width = `${((segment.end - segment.start) / record.video.duration) * 100}%`;
      mark.style.background = color;
      mark.title = `${segment.brand} ${P.stamp(segment.start)}–${P.stamp(segment.end)}`;
      $("meter").append(mark);
      const row = document.createElement("article");
      row.className = "segment";
      row.style.borderLeft = `3px solid ${color}`;
      const title = document.createElement("strong");
      title.textContent = `${P.stamp(segment.start)}–${P.stamp(segment.end)} · ${segment.brand} · ${segment.confidence.toFixed(2)}`;
      const tag = document.createElement("span");
      tag.className = "segment-tag";
      tag.textContent = confidenceLabel(segment);
      tag.style.background = color;
      title.append(" ", tag);
      const reason = document.createElement("p");
      reason.className = "reason";
      reason.textContent = segment.reason;
      const actions = document.createElement("div");
      actions.className = "actions";
      for (const [action, label] of [
        ["preview", `试听第 ${index + 1} 段边界`],
        ["jump", `跳至第 ${index + 1} 段结束`],
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.dataset.segmentAction = action;
        button.addEventListener("click", (event) => {
          if (event.isTrusted) {
            run(action, index);
          }
        });
        actions.append(button);
      }
      row.append(title, reason, actions);
      $("segments").append(row);
    }
    if (!record.segments.length) {
      $("segments").textContent = "本轮识别为 0 段广告。";
    }
  }
  // Outline mode: one card per section with its own title and summary, plus a jump
  // button so the outline doubles as navigation. Ads stay in their own list below.
  function renderOutline() {
    const record = current?.record;
    const sections = Array.isArray(record?.sections) ? record.sections : [];
    const panel = $("outline");
    if (!sections.length) {
      panel.hidden = true;
      $("outline-list").replaceChildren();
      return;
    }
    panel.hidden = false;
    $("outline-summary").textContent = `分段总结 · ${sections.length} 段`;
    const list = $("outline-list");
    list.replaceChildren();
    sections.forEach((section, index) => {
      const row = document.createElement("article");
      row.className = "section-row";
      const title = document.createElement("strong");
      title.textContent = `${P.stamp(section.start)}–${P.stamp(section.end)} · ${section.title}`;
      const summary = document.createElement("p");
      summary.className = "reason";
      summary.textContent = section.summary;
      const actions = document.createElement("div");
      actions.className = "actions";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `跳到第 ${index + 1} 段`;
      button.dataset.outlineAction = "jump";
      button.addEventListener("click", (event) => {
        if (event.isTrusted) {
          run("outline-jump", index);
        }
      });
      actions.append(button);
      row.append(title, summary, actions);
      list.append(row);
    });
  }
  function renderCorrection() {
    const panel = $("correction");
    const record = current?.record;
    if (!editing || !record) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    $("correction-toggle").textContent = "收起";
    const list = $("correction-list");
    list.replaceChildren();
    if (!draft.length) {
      list.textContent = "当前没有广告区间。可「添加片段」或直接保存为无广告。";
    }
    draft.forEach((segment, index) => {
      const row = document.createElement("div");
      row.className = "correction-row";
      const start = document.createElement("input");
      start.type = "number";
      start.step = "0.1";
      start.min = "0";
      start.value = String(segment.start);
      start.title = "开始（秒）";
      start.addEventListener("input", () => {
        draft[index].start = Number(start.value);
      });
      const end = document.createElement("input");
      end.type = "number";
      end.step = "0.1";
      end.min = "0";
      end.value = String(segment.end);
      end.title = "结束（秒）";
      end.addEventListener("input", () => {
        draft[index].end = Number(end.value);
      });
      const brand = document.createElement("input");
      brand.type = "text";
      brand.className = "brand";
      brand.value = segment.brand;
      brand.title = "品牌";
      brand.addEventListener("input", () => {
        draft[index].brand = brand.value;
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.textContent = "删除";
      remove.addEventListener("click", (event) => {
        if (event.isTrusted) {
          draft.splice(index, 1);
          renderCorrection();
        }
      });
      row.append(start, end, remove, brand);
      list.append(row);
    });
  }
  function renderTranscript() {
    const panel = $("transcript");
    if (!transcriptOpen) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const list = $("transcript-list");
    list.replaceChildren();
    const cues = transcriptData?.cues || [];
    $("transcript-status").textContent = transcriptData
      ? `${cues.length} 句字幕 · 来源 ${P.subtitleLabel(transcriptData.source) || transcriptData.source}`
      : "正在读取字幕…";
    if (!cues.length) {
      return;
    }
    const segments = current?.record?.segments || [];
    for (const cue of cues) {
      const line = document.createElement("p");
      line.className = "transcript-line";
      const from = Number(cue.from) || 0;
      const isAd = segments.some((s) => from < s.end && Number(cue.to) > s.start);
      if (isAd) {
        line.classList.add("ad");
      }
      const time = document.createElement("span");
      time.className = "transcript-time";
      time.textContent = P.stamp(from);
      line.append(time, document.createTextNode(String(cue.content ?? "").trim()));
      list.append(line);
    }
  }
  async function toggleTranscript() {
    const request = ++transcriptRequest;
    transcriptOpen = !transcriptOpen;
    if (transcriptOpen && !transcriptData) {
      $("transcript").hidden = false;
      $("transcript-list").replaceChildren();
      $("transcript-status").textContent = "正在读取字幕…";
      try {
        const data = await page("transcript");
        if (disposed || request !== transcriptRequest) {
          return;
        }
        transcriptData = data;
      } catch (error) {
        if (disposed || request !== transcriptRequest) {
          return;
        }
        $("transcript-status").textContent = error.message;
        return;
      }
    }
    render();
  }
  function exportFile(kind) {
    const record = current?.record;
    const X = globalThis.ReelSkipExport;
    if (!record || !X) {
      return;
    }
    const base = videoBase();
    if (kind === "srt") {
      const cues = transcriptData?.cues || [];
      if (!cues.length) {
        $("transcript-status").textContent = "暂无字幕可导出，请先展开字幕。";
        return;
      }
      download(`${base}-reelskip.srt`, X.cuesToSrt(cues, record.segments), "application/x-subrip");
    } else if (kind === "csv") {
      download(`${base}-reelskip.csv`, X.segmentsToCsv(record.segments), "text/csv");
    } else if (kind === "outline-csv") {
      const sections = Array.isArray(record.sections) ? record.sections : [];
      if (!sections.length) {
        return;
      }
      download(`${base}-reelskip-outline.csv`, X.sectionsToCsv(sections), "text/csv");
    } else if (kind === "json") {
      const doc = X.buildExport(record, { cues: transcriptData?.cues || null, now: Date.now() });
      download(`${base}-reelskip.json`, JSON.stringify(doc, null, 2), "application/json");
    }
  }
  function startEditing() {
    const record = current?.record;
    if (!record) {
      return;
    }
    editSession++;
    editing = true;
    draft = record.segments.map((segment) => ({
      start: Number(segment.start.toFixed(1)),
      end: Number(segment.end.toFixed(1)),
      brand: segment.brand,
      start_id: segment.start_id,
      end_id: segment.end_id,
      confidence: segment.confidence,
      reason: segment.reason,
      evidence_ids: segment.evidence_ids,
      evidence: segment.evidence,
    }));
    $("correction-status").textContent = "";
    renderCorrection();
  }
  function stopEditing() {
    editSession++;
    editing = false;
    draft = [];
    renderCorrection();
  }
  async function saveCorrection() {
    const record = current?.record;
    if (!editing || !record || sending || current.busy) {
      return;
    }
    const session = ++editSession;
    epoch++;
    $("correction-status").textContent = "正在保存…";
    try {
      const result = await page("edit", undefined, {
        segments: draft,
        summary: record.summary,
      });
      if (disposed || session !== editSession) {
        return;
      }
      epoch++;
      setCurrent(result);
      recordRendered = "";
      editing = false;
      draft = [];
      problem = "";
    } catch (error) {
      if (!disposed && session === editSession) {
        $("correction-status").textContent = error.message;
      }
      return;
    }
    render();
  }
  function render() {
    if (disposed) {
      return;
    }
    const settings = current?.settings || active?.settings || {};
    const cacheOnly = !settings.hasKey || !settings.consent;
    const record = current?.record;
    const busy = sending || current?.busy;
    const available = Boolean(current?.video);
    $("video-title").textContent =
      record?.video.title ||
      current?.videoTitle ||
      active?.video?.bvid ||
      "请打开 B站视频、播放列表或番剧集数页";
    $("source").textContent = record
      ? P.sourceLabel(record.source, record.model)
      : current?.analyzing
        ? "分析中"
        : cacheOnly
          ? "缓存模式"
          : "本地优先";
    $("status").textContent =
      problem ||
      (!current?.busy && current?.warning) ||
      current?.message ||
      (active?.video
        ? "正在连接视频页…"
        : "打开 B站视频、播放列表或番剧集数页后，点击工具栏的 ReelSkip 图标即可操作。");
    $("status").classList.toggle("error", Boolean(problem) || current?.stage === "error");
    for (const name of actionNames) {
      $(name).disabled = !available || busy;
    }
    $("analyze").textContent = cacheOnly
      ? settings.sharedRead
        ? current?.asrRequired
          ? "转写并查询共享缓存"
          : "查询共享缓存"
        : "读取本地缓存"
      : record
        ? "重新分析（再次计费）"
        : "分析当前视频";
    $("online").disabled = !available || busy || !settings.sharedRead;
    if (current?.exempt) {
      $("analyze").disabled = true;
      $("online").disabled = true;
    }
    $("toggle").textContent = "自动跳过广告";
    $("toggle").setAttribute("aria-checked", String(Boolean(settings.autoSkip)));
    $("skip").disabled = busy || !current?.player?.canSkip;
    $("undo").disabled = busy || !current?.player?.canUndo;
    $("edit").hidden = !record;
    $("edit").disabled = busy || !record;
    $("upload").hidden =
      !record || !settings.sharedUpload || (record.sharedSource && !record.feedbackAvailable);
    $("upload").textContent = record?.feedbackAvailable
      ? "提交修正反馈（人工审核）"
      : "上传到线上缓存";
    $("report").hidden = !record?.sharedSource || Boolean(record?.feedbackAvailable);
    $("report-note").hidden = !record?.sharedSource || Boolean(record?.feedbackAvailable);
    $("report").disabled =
      busy ||
      !record?.sharedSource ||
      !settings.hasKey ||
      !settings.consent ||
      !settings.sharedUpload;
    $("edit").hidden = !record;
    $("export-csv").hidden = !record || !record.segments.length;
    $("export-outline").hidden = !Array.isArray(record?.sections) || !record.sections.length;
    $("export-json").hidden = !record;
    $("transcript-toggle").hidden = !record || !current?.subtitleSource;
    renderRecords();
    renderOutline();
    renderTranscript();
    if (editing && record) {
      renderCorrection();
    } else {
      $("correction").hidden = true;
    }
    for (const button of root.querySelectorAll("[data-segment-action]")) {
      button.disabled = busy || !current?.player?.ready;
    }
    const lines = [];
    if (cacheOnly) {
      lines.push("缓存模式：直接复用已有标记。API Key 用于自行识别新的广告区间。");
    }
    if (current?.subtitleSource) {
      lines.push(P.subtitleLabel(current.subtitleSource));
    }
    if (record) {
      lines.push(
        `${record.cueCount} 句字幕 · ${record.model} · ${(record.elapsedMs / 1000).toFixed(2)} 秒`,
      );
      const duration = record.video?.duration || 0;
      const adSeconds = record.segments.reduce(
        (sum, segment) => sum + Math.max(0, segment.end - segment.start),
        0,
      );
      if (duration > 0) {
        lines.push(
          `广告总长 ${adSeconds.toFixed(1)} 秒 · 占全片 ${((adSeconds / duration) * 100).toFixed(1)}%`,
        );
      }
    }
    if (current?.metrics) {
      lines.push(
        `本视频近期记录：模型请求 ${current.metrics.apiCalls} 次 · 缓存命中 ${current.metrics.cacheHits} 次`,
      );
    }
    $("meta").textContent = lines.join("\n");
    $("upload-status").textContent = record?.feedbackAvailable
      ? "修正已保存到本地；提交后进入云端人工审核，不调用 AI、不消耗 Token。"
      : settings.sharedUpload && settings.autoUpload
        ? "新识别结果自动上传：开 · 可在设置中关闭"
        : "自动上传：关 · 可在设置中调整";
  }
  async function poll() {
    if (disposed || !active?.video || polling || sending) {
      return;
    }
    polling = true;
    const started = epoch;
    try {
      const result = await page("state");
      if (started === epoch) {
        setCurrent(result);
        problem = "";
      }
    } catch (error) {
      if (started === epoch) {
        setCurrent(null);
        problem = error.message;
      }
    } finally {
      polling = false;
      render();
    }
  }
  function analysisConfirmation(state) {
    const reasons = [];
    if (Number(state?.transcriptCharacters) > 120000) {
      reasons.push("字幕超过12万字符，自动识别已暂停。继续可能发送大量文本给 AI。");
    }
    if (Number(state?.video?.duration) > 40 * 60) {
      reasons.push(
        !state.asrRequired
          ? "视频超过40分钟，将使用已有字幕进行识别。"
          : state.settings?.asrEnabled === false
            ? "未检测到字幕且视频超过40分钟；本地转写目前关闭。确认后将打开设置页，不会启动 AI。"
            : "未检测到字幕且视频超过40分钟，需要先下载音轨并进行本地转写。",
      );
    }
    if (!reasons.length) {
      return "";
    }
    return `${reasons.join("\n\n")}\n\n继续识别可能消耗大量 Token，并导致较高计费。只有确认后才继续；取消不会调用 AI。是否继续？`;
  }
  async function run(action, index, extra) {
    if (disposed || !current?.video || sending) {
      return;
    }
    sending = true;
    epoch++;
    problem = "";
    render();
    try {
      setCurrent(await page(action, index, extra));
    } catch (error) {
      problem = error.message;
    } finally {
      sending = false;
      render();
    }
  }
  for (const action of actionNames) {
    if (action === "edit") {
      continue;
    }
    $(action).addEventListener("click", (event) => {
      if (!event.isTrusted) {
        return;
      }
      if (action === "report") {
        const accepted = confirm(
          "将调用你配置的 AI 重新识别并提交纠错报告。可能消耗大量 Token 并产生较高费用；未确认前不会开始。是否继续？",
        );
        if (!accepted) {
          return;
        }
      }
      if (action === "analyze") {
        const warning = analysisConfirmation(current);
        if (warning && !confirm(warning)) {
          return;
        }
        if (
          current.asrRequired &&
          Number(current.video?.duration) > 40 * 60 &&
          current.settings?.asrEnabled === false
        ) {
          openOptions();
          return;
        }
        run(action, undefined, { manualConfirmed: true });
        return;
      }
      run(action);
    });
  }
  $("edit").addEventListener("click", (event) => {
    if (!event.isTrusted) {
      return;
    }
    if (editing) {
      stopEditing();
    } else {
      startEditing();
    }
    render();
  });
  $("correction-toggle").addEventListener("click", (event) => {
    if (event.isTrusted) {
      stopEditing();
      render();
    }
  });
  $("correction-add").addEventListener("click", (event) => {
    if (!event.isTrusted) {
      return;
    }
    const last = draft[draft.length - 1];
    const start = last ? Number(last.end) : 0;
    draft.push({
      start,
      end: start + 10,
      brand: "手动标记",
      start_id: last?.end_id || 1,
      end_id: last?.end_id || 1,
      confidence: 1,
      reason: "手动添加",
      evidence_ids: [],
      evidence: [],
    });
    renderCorrection();
  });
  $("correction-none").addEventListener("click", (event) => {
    if (event.isTrusted) {
      draft = [];
      renderCorrection();
    }
  });
  $("correction-save").addEventListener("click", (event) => {
    if (event.isTrusted) {
      saveCorrection();
    }
  });
  $("options").addEventListener("click", (event) => {
    if (event.isTrusted) {
      openOptions();
    }
  });
  $("transcript-toggle").addEventListener("click", () => {
    toggleTranscript();
  });
  $("export-srt").addEventListener("click", () => {
    exportFile("srt");
  });
  $("export-csv").addEventListener("click", () => {
    exportFile("csv");
  });
  $("export-outline").addEventListener("click", () => {
    exportFile("outline-csv");
  });
  $("export-json").addEventListener("click", () => {
    exportFile("json");
  });
  background({ type: "GET_ACTIVE" })
    .then(async (data) => {
      if (disposed) {
        return;
      }
      active = data;
      render();
      await poll();
    })
    .catch((error) => {
      problem = error.message;
      render();
    });
  // Both platforms stop UI polling when the panel closes; the controller stays alive.
  const interval = setInterval(poll, 500);
  return () => {
    disposed = true;
    epoch++;
    clearInterval(interval);
  };
};
