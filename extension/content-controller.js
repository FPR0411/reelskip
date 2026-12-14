globalThis.ReelSkipContent = function startContent(transport) {
  "use strict";
  const { request, subscribe, hostId } = transport;
  const P = globalThis.ReelSkipPlayer;
  const timeline = new globalThis.ReelSkipTimeline(undefined, {
    // A section tick on the progress bar jumps to that chapter. It is a plain
    // seek, so no ad is recorded as skipped and auto-skip keeps working.
    onSection(index) {
      try {
        control({
          action: "outline-jump",
          index,
          route: ref?.route,
          // The tick belongs to the record currently drawn on the bar, so it
          // passes the same token the popup would; a stale tick is rejected.
          recordToken: snapshot().recordToken,
        });
      } catch {
        // A stale tick (video switched, task busy) must not throw inside a DOM
        // event handler; the next render redraws the real state.
      }
    },
  });
  const abort = new AbortController();
  const observers = new Set();
  let ref = null;
  let generation = 0;
  let activityId = 0;
  let routeSince = 0;
  let video = null;
  let observedSource = "";
  let mediaRoute = null;
  let awaitMedia = false;
  let state = {};
  let settings = {
    autoSkip: false,
    autoAnalyze: false,
    confidenceThreshold: 0.9,
    hasKey: false,
    consent: false,
  };
  let settingsReady = false;
  let loading = false;
  let analyzing = false;
  let stage = "loading";
  let message = "正在准备…";
  let lastSkip = null;
  let skipSequence = 0;
  const ignored = new Set();
  const completed = new Set();
  const promptedVideos = new Set();
  let costDialog = null;
  function dismissCostDialog() {
    if (costDialog) {
      costDialog.close();
      costDialog.remove();
      costDialog = null;
    }
  }
  function offerAnalysis(warning) {
    const identity = `${ref.bvid || ref.route}:${ref.page || 1}:${state.video?.cid || ""}`;
    if (promptedVideos.has(identity)) {
      return;
    }
    promptedVideos.add(identity);
    const epoch = generation;
    const dialog = document.createElement("dialog");
    costDialog = dialog;
    dialog.setAttribute("aria-label", "ReelSkip 视频识别确认");
    dialog.style.cssText =
      "max-width:min(26rem,85vw);padding:20px;border:1px solid #cbd5e1;border-radius:12px;background:white;color:#172b40;margin:auto;font:16px/1.6 system-ui";
    const heading = document.createElement("strong");
    heading.textContent = state.asrRequired
      ? "先在本地转写，再识别广告？"
      : "要识别这个视频里的广告吗？";
    const description = document.createElement("p");
    const needsSettings =
      !settings.hasKey || !settings.consent || (state.asrRequired && !settings.asrEnabled);
    description.style.whiteSpace = "pre-line";
    description.textContent =
      warning + (needsSettings ? " 请先在设置中完成 AI 授权或开启所需的本地转写。" : "");
    const later = document.createElement("button");
    later.textContent = "暂不识别";
    later.autofocus = true;
    const proceed = document.createElement("button");
    proceed.textContent = needsSettings ? "打开设置" : "开始识别";
    for (const button of [later, proceed]) {
      button.type = "button";
      button.style.cssText = "margin:8px 8px 0 0;padding:6px 14px;cursor:pointer";
      button.addEventListener("click", (event) => {
        if (!event.isTrusted || costDialog !== dialog) {
          return;
        }
        dismissCostDialog();
        if (
          button === later ||
          epoch !== generation ||
          P.parse(location.href)?.route !== ref?.route ||
          state.record ||
          state.filtered ||
          state.exempt ||
          state.error ||
          loading ||
          analyzing ||
          uploading
        ) {
          return;
        }
        if (
          needsSettings ||
          !settings.consent ||
          !settings.hasKey ||
          (state.asrRequired && !settings.asrEnabled)
        ) {
          void send({ type: "OPEN_OPTIONS" }).catch(showError);
        } else {
          void analyze(false, false);
        }
      });
    }
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      dismissCostDialog();
    });
    dialog.append(heading, description, later, proceed);
    document.body.append(dialog);
    dialog.showModal();
  }
  const autoAttempted = new Set();
  let seekIntent = null;
  let externalSeek = false;
  // Platforms provide transport and controls; playback stays in this shared controller.
  const host = document.createElement("div");
  host.id = hostId;
  host.hidden = true;
  document.body.append(host);
  let uploading = false;
  let displayedMessage = "";
  let prefetchedListRoute = "";
  const prefetchedListVideos = new Set();
  let lastListPrefetchAt = 0;

  async function send(payload) {
    try {
      const response = await request(payload);
      if (!response?.ok) {
        const error = new Error(response?.error?.message || "扩展响应未完成，请刷新视频页。");
        error.code = response?.error?.code || "MESSAGE";
        throw error;
      }
      return response.data;
    } catch (error) {
      if (/context invalidated|Receiving end does not exist/i.test(error.message)) {
        throw new Error("扩展已更新，请刷新视频页面。", { cause: error });
      }
      throw error;
    }
  }
  function showError(error) {
    stage = "error";
    host.dataset.errorCode = error.code || "MESSAGE";
    message = error.message || "操作未完成，请重试。";
    render();
  }
  function valid() {
    return Boolean(
      ref &&
      P.parse(location.href)?.route === ref.route &&
      state.record &&
      !state.exempt &&
      !state.filtered &&
      !(settings.shortVideoExempt && video?.duration < settings.shortVideoMinutes * 60) &&
      video &&
      !awaitMedia &&
      video.readyState >= 1 &&
      Date.now() - routeSince > 600 &&
      P.matches(state.record, ref, video.duration),
    );
  }
  function currentSegment() {
    return valid() ? P.at(state.record.segments, video.currentTime, ignored) : null;
  }
  function seekTo(target, kind) {
    seekIntent = { video, target, kind, route: ref.route };
    externalSeek = false;
    video.currentTime = target;
  }
  function isOwnSeek() {
    return Boolean(
      seekIntent &&
      seekIntent.video === video &&
      seekIntent.route === ref?.route &&
      Math.abs(video.currentTime - seekIntent.target) <= 0.35,
    );
  }
  function seeking() {
    if (!isOwnSeek()) {
      seekIntent = null;
      externalSeek = true;
      ignored.clear();
      completed.clear();
      lastSkip = null;
    }
  }
  function seeked() {
    if (!video || video.seeking) {
      return;
    }
    const explicit = externalSeek || !isOwnSeek();
    seekIntent = null;
    externalSeek = false;
    if (explicit) {
      ignored.clear();
      completed.clear();
      lastSkip = null;
      host.dataset.lastAction = "seek";
      // An explicit timeline seek is also honored while the player is paused.
      const segment = currentSegment();
      if (
        segment &&
        settings.autoSkip &&
        P.automatic(state.record, segment, settings.confidenceThreshold)
      ) {
        jump(segment, true);
        return;
      }
    }
    render();
  }
  function jump(segment, automatic = false) {
    if (!valid() || video.seeking) {
      return;
    }
    const index = state.record.segments.indexOf(segment);
    lastSkip = {
      id: ++skipSequence,
      automatic,
      index,
      from: video.currentTime,
      to: Math.min(video.duration, segment.end + 0.05),
      seconds: Math.max(0, Math.min(video.duration, segment.end) - video.currentTime),
      route: ref.route,
    };
    completed.add(index);
    seekTo(lastSkip.to, "skip");
    host.dataset.lastJump = `${lastSkip.from.toFixed(3)}:${lastSkip.to.toFixed(3)}`;
    host.dataset.lastAction = "skip";
    render();
  }
  function undoSkip() {
    if (!valid() || !lastSkip || lastSkip.route !== ref.route || video.seeking) {
      return;
    }
    ignored.add(lastSkip.index);
    const target = lastSkip.from;
    lastSkip = null;
    seekTo(Math.max(0, target), "undo");
    host.dataset.lastAction = "undo";
    render();
  }
  async function toggleSkip() {
    if (!ref) {
      return;
    }
    const epoch = generation;
    const value = !settings.autoSkip;
    const previous = settings.autoSkip;
    settings = { ...settings, autoSkip: value };
    if (value) {
      ignored.clear();
      completed.clear();
      lastSkip = null;
    }
    render();
    try {
      const saved = await send({ type: "SET_AUTO_SKIP", video: ref, enabled: value });
      if (epoch !== generation) {
        return;
      }
      settings = saved;
      settingsReady = true;
    } catch (error) {
      if (epoch !== generation) {
        return;
      }
      settings.autoSkip = previous;
      showError(error);
    }
    render();
  }
  function apply(result, epoch) {
    if (epoch !== generation) {
      return;
    }
    const navigation = P.parse(location.href);
    if (result.video && navigation?.route === ref?.route) {
      ref = {
        ...navigation,
        ...result.video,
        kind: navigation.kind,
        route: navigation.route,
      };
    }
    const changed =
      state.record?.key !== result.record?.key ||
      state.record?.createdAt !== result.record?.createdAt;
    state = result;
    if (
      result.record ||
      result.error ||
      result.filtered ||
      result.exempt ||
      !analysisConfirmation()
    ) {
      dismissCostDialog();
    }
    if (result.settings) {
      settings = result.settings;
      settingsReady = true;
    }
    host.dataset.build = settings.buildVersion || "";
    host.dataset.errorCode = result.error?.code || "";
    stage = result.error
      ? "error"
      : result.filtered
        ? "filtered"
        : result.record
          ? "ready"
          : "idle";
    message =
      result.error?.message ||
      result.warning ||
      result.notice ||
      (result.record
        ? `${result.record.segments.length} 个广告区间已就绪。`
        : `已读取 ${result.cueCount} 条字幕，等待分析。`);
    if (changed) {
      ignored.clear();
      completed.clear();
      lastSkip = null;
    }
    render();
    maybeAuto();
  }
  async function refresh(preferShared = false, transcribeForCache = false) {
    if (!ref || loading || analyzing) {
      return;
    }
    const epoch = generation;
    activityId++;
    loading = true;
    stage = "loading";
    message = transcribeForCache
      ? "正在准备本地转写并查询共享缓存…"
      : preferShared
        ? "正在读取字幕并查询线上缓存…"
        : "正在读取字幕并查询缓存…";
    render();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          apply(
            await send({
              type: "GET_PAGE_STATE",
              video: ref,
              preferShared,
              ...(transcribeForCache ? { transcribeForCache: true } : {}),
            }),
            epoch,
          );
          break;
        } catch (error) {
          if (error.code !== "SENDER" || attempt === 2) {
            throw error;
          }
          message = "正在跟随视频页面切换…";
          render();
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (epoch !== generation || abort.signal.aborted) {
            return;
          }
        }
      }
    } catch (error) {
      if (epoch === generation) {
        showError(error);
      }
    } finally {
      if (epoch === generation) {
        loading = false;
        render();
        maybeAuto();
      }
    }
  }
  async function analyze(force, automatic) {
    if (!ref || analyzing || loading) {
      return;
    }
    const epoch = generation;
    activityId++;
    analyzing = true;
    stage = "model";
    message = "正在准备广告识别…";
    render();
    try {
      apply(await send({ type: "ANALYZE", video: ref, force, automatic }), epoch);
    } catch (error) {
      if (epoch === generation) {
        showError(error);
      }
    } finally {
      if (epoch === generation) {
        analyzing = false;
        render();
      }
    }
  }
  async function edit(data) {
    if (!ref || !state.record || analyzing || loading) {
      return;
    }
    const epoch = generation;
    activityId++;
    analyzing = true;
    stage = "model";
    message = "正在保存手动修正…";
    render();
    try {
      apply(
        await send({
          type: "UPDATE_RECORD",
          video: ref,
          key: state.record.key,
          segments: data.segments,
          summary: data.summary,
        }),
        epoch,
      );
    } catch (error) {
      if (epoch === generation) {
        showError(error);
      }
    } finally {
      if (epoch === generation) {
        analyzing = false;
        render();
      }
    }
  }
  function analysisConfirmation() {
    const reasons = [];
    if (Number(state.transcriptCharacters) > 120000) {
      reasons.push("字幕超过12万字符，自动识别已暂停。继续可能发送大量文本给 AI。");
    }
    if (Number(state.video?.duration) > 40 * 60) {
      reasons.push(
        state.asrRequired
          ? "视频超过40分钟且没有字幕，需要先下载音轨并进行本地转写。"
          : "视频超过40分钟，将使用已有字幕进行识别。",
      );
    }
    if (!reasons.length) {
      return "";
    }
    return `${reasons.join("\n\n")}\n\n继续识别可能消耗大量 Token 并产生较高费用。确认后才开始。`;
  }
  function maybeAuto() {
    if (
      !ref ||
      state.record ||
      (!state.cueCount && !state.asrRequired) ||
      state.exempt ||
      state.filtered ||
      state.error ||
      loading ||
      analyzing ||
      uploading ||
      document.visibilityState !== "visible" ||
      P.parse(location.href)?.route !== ref.route
    ) {
      return;
    }
    const warning = analysisConfirmation();
    if (warning) {
      offerAnalysis(warning);
      return;
    }
    if (
      !settings.autoAnalyze ||
      !settings.consent ||
      !settings.hasKey ||
      autoAttempted.has(ref.route)
    ) {
      return;
    }
    autoAttempted.add(ref.route);
    analyze(false, true);
  }
  async function reportError() {
    if (!state.record || !ref || analyzing || loading || uploading) {
      return;
    }
    const epoch = generation;
    activityId++;
    analyzing = true;
    stage = "model";
    message = "正在重新分析并提交纠错报告…";
    render();
    try {
      apply(await send({ type: "REPORT_ERROR", video: ref, key: state.record.key }), epoch);
    } catch (error) {
      if (epoch === generation) {
        showError(error);
      }
    } finally {
      if (epoch === generation) {
        analyzing = false;
        render();
      }
    }
  }
  async function upload() {
    if (!state.record || !ref || uploading) {
      return;
    }
    const epoch = generation;
    uploading = true;
    state.warning = "";
    message = "正在上传线上缓存…";
    render();
    try {
      const receipt = await send({ type: "UPLOAD", video: ref, key: state.record.key });
      if (epoch !== generation) {
        return;
      }
      message =
        receipt.status === "accepted"
          ? "已提交线上缓存，可点击「读取线上缓存」验证。"
          : "候选已提交，状态：" + receipt.status;
      host.dataset.errorCode = "";
      stage = "ready";
    } catch (error) {
      if (epoch === generation) {
        showError(error);
      }
    } finally {
      if (epoch === generation) {
        uploading = false;
        render();
      }
    }
  }
  function render() {
    const segment = currentSegment();
    if (
      segment &&
      settings.autoSkip &&
      valid() &&
      !video.paused &&
      !video.seeking &&
      !externalSeek &&
      !completed.has(state.record.segments.indexOf(segment)) &&
      P.automatic(state.record, segment, settings.confidenceThreshold)
    ) {
      jump(segment, true);
      return;
    }
    host.dataset.state = stage;
    host.dataset.cacheSource = state.record?.source || "";
    host.dataset.subtitleSource = state.subtitleSource || "";
    host.dataset.video = ref?.route || "";
    const review = segment && P.review(state.record, segment, settings.confidenceThreshold);
    const playback = segment
      ? (review ? `仅标记 · ${review} · ` : "当前广告：") +
        segment.brand +
        " · " +
        P.stamp(segment.start) +
        " → " +
        P.stamp(segment.end)
      : lastSkip
        ? "已跳过 " + (state.record?.segments[lastSkip.index]?.brand || "广告") + "，可撤销返回。"
        : "";
    displayedMessage =
      stage === "error" || loading || analyzing || uploading
        ? message
        : awaitMedia
          ? "等待新视频媒体就绪…"
          : playback || message;
    // Every detected segment is drawn on the native progress bar so users can
    // see all candidate ads (not just those above the auto-skip threshold).
    // Gold = eligible, amber = review, blue = manual correction.
    const markerRecord = valid() ? state.record : null;
    const markerSegments = markerRecord
      ? markerRecord.segments.filter((item, index) => !ignored.has(index))
      : [];
    // Outline mode also draws one tick per section start, so the progress bar
    // doubles as a chapter list the user can click.
    timeline.sync(
      markerRecord,
      video,
      markerSegments,
      markerRecord?.sections || [],
      settings.confidenceThreshold,
    );
    if (state.metrics) {
      host.dataset.apiCalls = String(state.metrics.apiCalls);
      host.dataset.cacheHits = String(state.metrics.cacheHits);
    } else {
      delete host.dataset.apiCalls;
      delete host.dataset.cacheHits;
    }
    for (const listener of observers) {
      try {
        listener(snapshot());
      } catch {
        // Optional decorations must remain isolated from video playback.
      }
    }
  }
  function snapshot() {
    const busy = loading || analyzing || uploading;
    return {
      ...state,
      activityId,
      video: ref,
      videoTitle: state.video?.title || "",
      settings,
      settingsReady,
      stage,
      message: displayedMessage,
      busy,
      analyzing,
      uploading,
      recordToken: state.record ? state.record.key + ":" + state.record.createdAt : "",
      player: {
        ready: valid() && !video.seeking,
        canSkip: Boolean(currentSegment() && !video?.seeking),
        canUndo: Boolean(lastSkip && valid() && !video.seeking),
        lastSkip: lastSkip && valid() ? { ...lastSkip } : null,
        currentTime: video?.currentTime || 0,
        paused: video?.paused ?? true,
      },
    };
  }
  function control(data) {
    // Polling reads existing page state; only explicit refresh reloads subtitles.
    tick();
    if (data.action === "state") {
      return snapshot();
    }
    const fail = (code, text) => {
      throw Object.assign(new Error(text), { code });
    };
    if (!ref || data.route !== ref.route) {
      fail("SENDER", "视频已切换，请等待弹窗更新后重试。");
    }
    if (data.action === "transcript") {
      // Read-only: fetch cached subtitle/ASR cues for viewing and export. Runs
      // without a record so users can inspect the transcript before analysis.
      const epoch = generation;
      const target = ref;
      return send({ type: "TRANSCRIPT", video: target }).then((result) => {
        // URL changes can precede tick(); generation also catches A -> B -> A.
        if (
          epoch !== generation ||
          P.parse(location.href)?.route !== target.route ||
          ["bvid", "page", "cid"].some(
            (key) =>
              ref?.[key] !== undefined && ref[key] !== null && ref[key] !== result?.video?.[key],
          )
        ) {
          fail("SENDER", "视频已切换，请重新读取当前视频的字幕。");
        }
        return result;
      });
    }
    if (loading || analyzing || uploading) {
      fail("BUSY", "当前任务正在进行，请稍后操作。");
    }
    if (
      state.exempt &&
      ["analyze", "skip", "preview", "jump", "outline-jump", "upload", "report"].includes(
        data.action,
      )
    ) {
      fail("EXEMPT", "当前视频已按时长豁免，可在设置中调整分钟数。");
    }
    if (
      state.filtered &&
      ["analyze", "skip", "preview", "jump", "outline-jump", "upload", "report"].includes(
        data.action,
      )
    ) {
      fail("FILTERED", "当前视频已按名单过滤，可在设置中调整过滤名单。");
    }
    if (
      [
        "analyze",
        "skip",
        "undo",
        "preview",
        "jump",
        "outline-jump",
        "upload",
        "report",
        "edit",
      ].includes(data.action) &&
      data.recordToken !== snapshot().recordToken
    ) {
      fail("CACHE", "广告标记已更新，请等待弹窗更新后重试。");
    }
    if (
      ["skip", "undo", "preview", "jump", "outline-jump"].includes(data.action) &&
      (!valid() || video.seeking)
    ) {
      fail("PLAYER", "请等待当前视频媒体就绪。");
    }
    switch (data.action) {
      case "analyze": {
        const warning = analysisConfirmation();
        if (warning && data.manualConfirmed !== true && !confirm(warning)) {
          message = "已取消分析；没有下载音轨或调用 AI。";
          render();
          break;
        }
        if (!settings.hasKey || !settings.consent) {
          refresh(Boolean(settings.sharedRead), Boolean(state.asrRequired && settings.sharedRead));
        } else {
          analyze(Boolean(state.record), false);
        }
        break;
      }
      case "refresh":
        refresh();
        break;
      case "online":
        if (!settings.sharedRead) {
          fail("SHARED_DISABLED", "请在设置中开启线上查询。");
        }
        refresh(true);
        break;
      case "toggle":
        toggleSkip();
        break;
      case "skip": {
        const segment = currentSegment();
        if (segment) {
          jump(segment);
        }
        break;
      }
      case "undo":
        undoSkip();
        break;
      case "preview":
      case "jump": {
        const index = data.index;
        if (!Number.isInteger(index) || index < 0 || !state.record.segments[index]) {
          fail("MESSAGE", "广告区间编号异常。");
        }
        if (data.action === "jump") {
          jump(state.record.segments[index]);
        } else {
          ignored.add(index);
          lastSkip = null;
          seekTo(Math.max(0, state.record.segments[index].start - 2), "preview");
          host.dataset.lastAction = "preview";
          render();
        }
        break;
      }
      case "outline-jump": {
        // Jump to the start of an outline section. It is a plain seek, so no ad is
        // marked as skipped and auto-skip keeps working from the new position.
        const section = state.record?.sections?.[data.index];
        if (!section) {
          fail("MESSAGE", "分段提纲编号异常。");
        }
        seekTo(Math.max(0, section.start), "outline");
        host.dataset.lastAction = "outline";
        render();
        break;
      }
      case "report":
        reportError();
        break;
      case "upload":
        if (!settings.sharedUpload || !state.record) {
          fail("SHARED_DISABLED", "请开启共享上传并准备当前视频标记。");
        }
        upload();
        break;
      case "edit":
        if (!state.record) {
          fail("CACHE", "请先准备当前视频标记再修正。");
        }
        edit({ segments: data.segments, summary: data.summary });
        break;
      default:
        fail("MESSAGE", "播放器操作类型异常。");
    }
    return snapshot();
  }
  function mediaLoaded() {
    mediaRoute = P.parse(location.href)?.route || null;
    awaitMedia = Boolean(ref && mediaRoute !== ref.route);
    observedSource = video?.currentSrc || "";
    seekIntent = null;
    externalSeek = false;
    render();
  }
  function detachMedia() {
    if (!video) {
      return;
    }
    video.removeEventListener("timeupdate", render);
    video.removeEventListener("loadedmetadata", mediaLoaded);
    video.removeEventListener("seeking", seeking);
    video.removeEventListener("seeked", seeked);
  }
  function prefetchListCache() {
    if (!ref || ref.kind !== "list") {
      prefetchedListRoute = "";
      prefetchedListVideos.clear();
      lastListPrefetchAt = 0;
      return;
    }
    if (prefetchedListRoute !== ref.route) {
      prefetchedListRoute = ref.route;
      prefetchedListVideos.clear();
      lastListPrefetchAt = 0;
    }
    const videos = [];
    const seen = new Set();
    for (const anchor of document.querySelectorAll('a[href*="/video/BV"]')) {
      let target;
      try {
        target = P.parse(new URL(anchor.href, location.href).href);
      } catch {
        continue;
      }
      if (target?.kind !== "video") {
        continue;
      }
      const key = `${target.bvid}:p${target.page}`;
      if (seen.has(key) || prefetchedListVideos.has(key)) {
        continue;
      }
      seen.add(key);
      videos.push({ bvid: target.bvid, page: target.page });
      if (videos.length >= 10) {
        break;
      }
    }
    if (videos.length === 0 || Date.now() - lastListPrefetchAt < 1000) {
      return;
    }
    lastListPrefetchAt = Date.now();
    for (const { bvid, page } of videos) {
      prefetchedListVideos.add(`${bvid}:p${page}`);
    }
    void send({ type: "PREFETCH_CACHE", video: ref, videos }).catch(() => {});
  }
  function tick() {
    const next = P.parse(location.href);
    const candidate =
      Array.from(document.querySelectorAll("video"))
        .filter((element) => element.getBoundingClientRect().width > 100)
        .sort((a, b) => {
          const x = a.getBoundingClientRect();
          const y = b.getBoundingClientRect();
          return y.width * y.height - x.width * x.height;
        })[0] || null;
    if (next?.route !== ref?.route) {
      dismissCostDialog();
      awaitMedia = Boolean(
        ref &&
        candidate &&
        candidate === video &&
        candidate.currentSrc === observedSource &&
        mediaRoute !== next?.route,
      );
      ref = next;
      generation++;
      routeSince = Date.now();
      state = {};
      lastSkip = null;
      seekIntent = null;
      externalSeek = false;
      timeline.clear();
      delete host.dataset.errorCode;
      delete host.dataset.lastJump;
      delete host.dataset.lastAction;
      loading = false;
      analyzing = false;
      uploading = false;
      ignored.clear();
      completed.clear();
      stage = "loading";
      message = "正在准备当前视频…";
      if (!ref) {
        render();
      }
      if (ref) {
        refresh();
        prefetchedListRoute = "";
      }
    }
    if (candidate !== video) {
      detachMedia();
      video = candidate;
      observedSource = video?.currentSrc || "";
      awaitMedia = false;
      mediaRoute = video?.readyState >= 1 ? ref?.route || null : null;
      seekIntent = null;
      externalSeek = false;
      if (video) {
        video.addEventListener("timeupdate", render);
        video.addEventListener("loadedmetadata", mediaLoaded);
        video.addEventListener("seeking", seeking);
        video.addEventListener("seeked", seeked);
      }
    } else if (video && video.currentSrc !== observedSource) {
      observedSource = video.currentSrc;
      mediaRoute = ref?.route || null;
      awaitMedia = false;
    }
    if (ref) {
      prefetchListCache();
      render();
      maybeAuto();
    }
  }
  const onMessage = (data) => {
    if (data.type === "REELSKIP_PROGRESS" && data.route === ref?.route) {
      if (data.job) {
        state = { ...state, job: data.job };
      }
      if (data.job?.status === "error") {
        stage = "error";
        message = data.job.message;
      } else if (loading || analyzing) {
        message = data.job?.message || data.message || message;
      }
      render();
    } else if (data.type === "REELSKIP_SETTINGS") {
      const listChanged = (key) =>
        JSON.stringify(settings[key] || []) !== JSON.stringify(data.settings[key] || []);
      const policyChanged =
        ["shortVideoExempt", "shortVideoMinutes", "asrEnabled"].some(
          (key) => settings[key] !== data.settings[key],
        ) ||
        settings.filterEnabled !== data.settings.filterEnabled ||
        listChanged("filterUploaders") ||
        listChanged("filterTags");
      const wasAutomatic = settings.autoAnalyze;
      const wasSkip = settings.autoSkip;
      settings = data.settings;
      settingsReady = true;
      if (policyChanged && ref) {
        state = { ...state, record: null };
        autoAttempted.delete(ref.route);
        refresh();
      }
      if (!wasSkip && settings.autoSkip) {
        ignored.clear();
        completed.clear();
        lastSkip = null;
      }
      if (!wasAutomatic && settings.autoAnalyze && ref) {
        autoAttempted.delete(ref.route);
      }
      render();
      maybeAuto();
    }
  };
  const unsubscribe = subscribe(onMessage);
  document.addEventListener("visibilitychange", maybeAuto, { signal: abort.signal });
  const interval = setInterval(tick, 400);
  tick();
  return {
    control,
    observe(listener) {
      observers.add(listener);
      listener(snapshot());
      return () => observers.delete(listener);
    },
    destroy() {
      dismissCostDialog();
      generation++;
      ref = null;
      clearInterval(interval);
      abort.abort();
      unsubscribe();
      observers.clear();
      detachMedia();
      timeline.clear();
      host.remove();
    },
  };
};
