(() => {
  "use strict";

  const DIGITS = {
    零: 0,
    〇: 0,
    一: 1,
    壹: 1,
    二: 2,
    贰: 2,
    两: 2,
    三: 3,
    叁: 3,
    四: 4,
    肆: 4,
    五: 5,
    伍: 5,
    六: 6,
    陆: 6,
    七: 7,
    柒: 7,
    八: 8,
    捌: 8,
    九: 9,
    玖: 9,
  };
  const UNITS = { 十: 10, 拾: 10, 百: 100, 佰: 100 };

  // 把「八」「十六」「二十一」「三十」这类中文数字转成阿拉伯数字。
  // 只处理时间场景会用到的较小数量级（0–9999），超出范围的保持原样。
  function chineseToNumber(text) {
    if (!/[零〇一壹二贰两三叁四肆五伍六陆七柒八捌九玖十拾百佰]/.test(text)) {
      return text;
    }
    let section = 0;
    let number = 0;
    for (const char of text) {
      if (char in DIGITS) {
        number = DIGITS[char];
      } else if (char in UNITS) {
        const unit = UNITS[char];
        if (unit >= 100) {
          section = (section + (number || 0)) * unit;
        } else {
          section += (number || 1) * unit;
        }
        number = 0;
      } else {
        return text;
      }
    }
    const total = section + number;
    return Number.isSafeInteger(total) && total >= 0 && total <= 9999 ? String(total) : text;
  }

  // 中文数字只在与时间单位相邻或独立成段时替换，避免影响普通正文。
  function normalizeNumbers(input) {
    return input.replace(/[零〇一壹二贰两三叁四肆五伍六陆七柒八捌九玖十拾百佰]+/g, (match) =>
      chineseToNumber(match),
    );
  }

  function normalizeText(value) {
    return String(value || "")
      .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
      .replace(/[：]/g, ":")
      .replace(/\s+/g, "");
  }

  const COLON = /(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?/;
  const HOURS = /(\d{1,3})(?:小时|时)(?:(\d{1,3})(?:分钟|分))?(?:(\d{1,3})(?:秒钟|秒))?/;
  // 分钟后面的秒可以省略单位：「八分十六」= 8 分 16 秒。
  const MINUTES = /(\d{1,3})(?:分钟|分)(?:(\d{1,3})(?:秒钟|秒)?)?/;
  const SECONDS = /(\d{1,3})(?:秒钟|秒)/;
  const KEYWORD = /空降|跳转|跳到|跳至|直达|传送|正片开始|op结束|跳过op|片头结束/i;

  // 解析弹幕里出现的跳转时间点，返回秒数；无法解析返回 null。
  // 单独出现的「3:2」这类冒号时间容易是比分/比例，要求附近有跳转关键词才采信。
  function parseTargetTime(rawText) {
    const text = normalizeNumbers(normalizeText(rawText));
    if (!text) {
      return null;
    }
    const hasKeyword = KEYWORD.test(text);
    let match = text.match(HOURS);
    if (match) {
      const value = Number(match[1]) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
      if (value > 0) {
        return value;
      }
    }
    match = text.match(MINUTES);
    if (match) {
      const value = Number(match[1]) * 60 + Number(match[2] || 0);
      if (value > 0) {
        return value;
      }
    }
    match = text.match(SECONDS);
    if (match) {
      const value = Number(match[1]);
      if (value > 0) {
        return value;
      }
    }
    match = text.match(COLON);
    if (match) {
      const value =
        match[3] !== undefined
          ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
          : Number(match[1]) * 60 + Number(match[2]);
      if (value > 0 && hasKeyword) {
        return value;
      }
    }
    return null;
  }

  // 只接受位于当前播放时间之后、5 秒提前量以内、且未超过视频时长的目标。
  function detectJumpTime(rawText, currentTime, duration) {
    const target = parseTargetTime(rawText);
    if (target === null || !Number.isFinite(currentTime) || !Number.isFinite(duration)) {
      return null;
    }
    if (target <= currentTime + 5 || target > duration) {
      return null;
    }
    return target;
  }

  function stamp(value) {
    const secs = Math.floor(value % 60);
    const mins = Math.floor(value / 60);
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  const DANMAKU_SELECTOR = [
    ".bili-danmaku-x-dm",
    ".danmaku-item",
    ".bpx-player-dm-wrap",
    '[class*="danmaku-item"]',
  ].join(",");

  // 弹幕空降：监听播放器弹幕层，解析出跳转时间点时给出一个可点击的小提示。
  // 自动跳转只在本功能开启且目标距离当前时间较近时执行，避免误伤正常观看。
  function startDanmaku(options = {}) {
    const doc = options.document || document;
    const enabled = options.enabled || (() => true);
    const seen = new Set();
    let chip = null;
    let chipTimer = 0;
    let destroyed = false;
    let lifetime = null;

    function currentVideo() {
      return (
        Array.from(doc.querySelectorAll(".bpx-player-container video")).find(
          (element) => element.getBoundingClientRect().width > 100,
        ) || null
      );
    }

    function player() {
      return doc.querySelector(".bpx-player-container");
    }

    function clearChip() {
      if (chip) {
        chip.remove();
        chip = null;
      }
      if (chipTimer) {
        clearTimeout(chipTimer);
        chipTimer = 0;
      }
    }

    function showChip(target) {
      const container = player();
      if (!container) {
        return;
      }
      clearChip();
      chip = doc.createElement("button");
      chip.type = "button";
      chip.className = "reelskip-danmaku-chip";
      chip.textContent = `空降 ${stamp(target)} ↦`;
      chip.title = "弹幕里有人报了跳转时间，点击跳过去";
      chip.style.cssText =
        "position:absolute;left:12px;bottom:58px;z-index:40;padding:4px 10px;border:0;border-radius:999px;" +
        "background:rgba(7,158,209,.92);color:#fff;font:600 12px/1.4 system-ui,'Microsoft YaHei',sans-serif;" +
        "cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);pointer-events:auto";
      chip.addEventListener("click", (event) => {
        if (!event.isTrusted) {
          return;
        }
        const video = currentVideo();
        if (video) {
          video.currentTime = target;
        }
        clearChip();
      });
      container.append(chip);
      chipTimer = setTimeout(clearChip, 12000);
    }

    function scan() {
      if (destroyed || !enabled()) {
        clearChip();
        return;
      }
      const video = currentVideo();
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
        return;
      }
      const nodes = doc.querySelectorAll(DANMAKU_SELECTOR);
      for (const node of nodes) {
        const text = node.textContent;
        if (!text || seen.has(text)) {
          continue;
        }
        const target = detectJumpTime(text, video.currentTime, video.duration);
        if (target !== null) {
          seen.add(text);
          const stored = options.onDetect?.(target, text);
          if (stored !== false) {
            showChip(target);
          }
          return;
        }
      }
      if (seen.size > 500) {
        seen.clear();
      }
    }

    function attach() {
      const container = player();
      if (!container) {
        return;
      }
      lifetime?.abort();
      lifetime = new AbortController();
      const observer = new MutationObserver(() => scan());
      observer.observe(container, { childList: true, subtree: true, characterData: true });
      lifetime.signal.addEventListener("abort", () => observer.disconnect());
    }

    const timer = setInterval(() => {
      if (!player()) {
        return;
      }
      if (!lifetime) {
        attach();
      }
      scan();
    }, 1500);
    scan();

    return {
      scan,
      parse: parseTargetTime,
      destroy() {
        destroyed = true;
        clearInterval(timer);
        lifetime?.abort();
        clearChip();
        seen.clear();
      },
    };
  }

  startDanmaku.parseTargetTime = parseTargetTime;
  startDanmaku.detectJumpTime = detectJumpTime;
  startDanmaku.chineseToNumber = chineseToNumber;
  globalThis.ReelSkipDanmaku = startDanmaku;
})();
