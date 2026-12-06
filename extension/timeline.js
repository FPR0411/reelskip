(() => {
  "use strict";
  // Two-tier marker colours keep the design language (gold ad ranges) while
  // distinguishing AI high-confidence hits from borderline / manual corrections.
  const GOLD = "#f6bd60";
  const AMBER = "#f6a817";
  const MANUAL = "#079ed1";
  // Outline sections get a neutral tick instead of a band: they mark where a
  // chapter starts, not a range to skip. Keep it off the gold/amber/blue scale.
  const SECTION = "#111827";
  function stamp(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const minutes = Math.floor(total / 60);
    return `${minutes}:${String(total % 60).padStart(2, "0")}`;
  }
  function markerColor(segment) {
    if (segment.manual) {
      return MANUAL;
    }
    const confidence = Number(segment.confidence);
    if (Number.isFinite(confidence) && confidence < 0.9) {
      return AMBER;
    }
    return GOLD;
  }
  class Timeline {
    constructor(doc = document, handlers = {}) {
      this.document = doc;
      this.layers = new Map();
      this.onSection = handlers.onSection || null;
    }
    remove(wrap, entry) {
      entry.layer.remove();
      if (entry.positionChanged && wrap.style.position === "relative") {
        wrap.style.position = entry.previousPosition;
      }
      this.layers.delete(wrap);
    }
    clear() {
      for (const [wrap, entry] of this.layers) {
        this.remove(wrap, entry);
      }
    }
    sync(record, video, segments = record?.segments || [], sections = record?.sections || []) {
      const player = video?.closest(".bpx-player-container");
      const targets =
        record && (segments.length || sections.length) && player
          ? Array.from(
              player.querySelectorAll(
                ".bpx-player-progress-schedule-wrap,.bpx-player-shadow-progress-schedule-wrap",
              ),
            )
          : [];
      const active = new Set(targets);
      for (const [wrap, entry] of this.layers) {
        if (!active.has(wrap) || !entry.layer.isConnected) {
          this.remove(wrap, entry);
        }
      }
      for (const wrap of targets) {
        let entry = this.layers.get(wrap);
        if (!entry) {
          const previousPosition = wrap.style.position;
          const positionChanged = globalThis.getComputedStyle(wrap).position === "static";
          if (positionChanged) {
            wrap.style.position = "relative";
          }
          const layer = this.document.createElement("div");
          layer.className = "reelskip-native-markers";
          layer.setAttribute("aria-hidden", "true");
          layer.style.cssText =
            "position:absolute;inset:0;display:block;pointer-events:none;z-index:2;overflow:hidden;border-radius:inherit";
          wrap.append(layer);
          entry = { layer, previousPosition, positionChanged, token: "" };
          this.layers.set(wrap, entry);
        }
        // A settings/preview change can alter the visible subset of the same record.
        const token = JSON.stringify([record.key, record.createdAt, segments, sections]);
        if (entry.token === token) {
          continue;
        }
        entry.token = token;
        entry.layer.replaceChildren();
        for (const segment of segments) {
          const marker = this.document.createElement("span");
          marker.className = "reelskip-native-marker";
          marker.dataset.start = String(segment.start);
          marker.dataset.end = String(segment.end);
          marker.dataset.brand = segment.brand;
          if (segment.confidence !== undefined) {
            marker.dataset.confidence = String(segment.confidence);
          }
          if (segment.manual) {
            marker.dataset.manual = "true";
          }
          const color = markerColor(segment);
          marker.style.cssText = `position:absolute;top:0;height:100%;display:block;pointer-events:none;background:${color};box-shadow:inset 0 0 0 1px #8b580044`;
          marker.style.left = `${(segment.start / record.video.duration) * 100}%`;
          marker.style.width = `${((segment.end - segment.start) / record.video.duration) * 100}%`;
          entry.layer.append(marker);
        }
        // Section ticks sit above the ad bands: a thin line per chapter start that
        // the user can click to jump there. The span itself is a wider transparent
        // hit area so a 2px line stays clickable; the layer stays click-through.
        for (const [index, section] of sections.entries()) {
          const tick = this.document.createElement("span");
          tick.className = "reelskip-native-section";
          tick.dataset.start = String(section.start);
          tick.dataset.index = String(index);
          tick.dataset.title = section.title;
          tick.title = `${stamp(section.start)} ${section.title}`;
          tick.style.cssText =
            "position:absolute;top:0;height:100%;width:11px;display:block;pointer-events:auto;cursor:pointer;background:transparent";
          tick.style.left = `${(section.start / record.video.duration) * 100}%`;
          tick.style.marginLeft = "-5px";
          const line = this.document.createElement("i");
          line.style.cssText = `position:absolute;left:5px;top:0;width:2px;height:100%;display:block;background:${SECTION};opacity:0.75`;
          tick.append(line);
          if (this.onSection) {
            tick.addEventListener("click", (event) => {
              if (event.isTrusted) {
                event.stopPropagation();
                this.onSection(index);
              }
            });
          }
          entry.layer.append(tick);
        }
      }
    }
  }
  globalThis.ReelSkipTimeline = Timeline;
})();
