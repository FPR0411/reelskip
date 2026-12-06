// 弹幕空降的时间解析回归：纯函数，无网络、无真实 DOM。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../extension/danmaku.js", import.meta.url), "utf8");

function load() {
  const sandbox = {
    // 运行环境里用到的计时器在 vm 沙箱中并不存在，测试里给出最小替身。
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox.ReelSkipDanmaku;
}

const D = load();

test("chineseToNumber handles common time-colloquial numerals", () => {
  assert.equal(D.chineseToNumber("八"), "8");
  assert.equal(D.chineseToNumber("十"), "10");
  assert.equal(D.chineseToNumber("十六"), "16");
  assert.equal(D.chineseToNumber("二十一"), "21");
  assert.equal(D.chineseToNumber("两"), "2");
  assert.equal(D.chineseToNumber("一百"), "100");
});

test("parseTargetTime understands seconds, minutes, hours and colon clocks", () => {
  assert.equal(D.parseTargetTime("空降8:16"), 8 * 60 + 16);
  assert.equal(D.parseTargetTime("空降 8分16秒"), 8 * 60 + 16);
  assert.equal(D.parseTargetTime("跳到十六分"), 16 * 60);
  assert.equal(D.parseTargetTime("正片开始 1:02:03"), 3600 + 2 * 60 + 3);
  assert.equal(D.parseTargetTime("空降 90 秒"), 90);
  assert.equal(D.parseTargetTime("八分十六"), 8 * 60 + 16);
});

test("parseTargetTime rejects bare clocks and non-time text", () => {
  // 没有跳转关键词的冒号时间更像比分/比例，不采信。
  assert.equal(D.parseTargetTime("比分 3:2"), null);
  assert.equal(D.parseTargetTime("哈哈哈哈哈"), null);
  assert.equal(D.parseTargetTime(""), null);
  assert.equal(D.parseTargetTime(null), null);
  // 关键词在附近才采信冒号时间。
  assert.equal(D.parseTargetTime("跳转 12:34 正片"), 12 * 60 + 34);
});

test("detectJumpTime only accepts future targets within video duration and 5s margin", () => {
  // 目标在 +5 秒提前量内视为过于接近，忽略。
  assert.equal(D.detectJumpTime("空降 8:16", 8 * 60 + 14, 3600), null);
  // 目标超过视频时长，忽略。
  assert.equal(D.detectJumpTime("空降 8:16", 0, 400), null);
  // 正常未来目标，接受。
  assert.equal(D.detectJumpTime("空降 8:16", 0, 3600), 8 * 60 + 16);
  // 当前时间已越过目标，忽略。
  assert.equal(D.detectJumpTime("空降 8:16", 900, 3600), null);
  // 非法时长/时间返回 null。
  assert.equal(D.detectJumpTime("空降 8:16", NaN, 3600), null);
  assert.equal(D.detectJumpTime("空降 8:16", 0, Infinity), null);
});

test("startDanmaku is a factory that exposes a destroy hook", () => {
  const fakeDocument = {
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const instance = D({ document: fakeDocument, enabled: () => false });
  assert.equal(typeof instance.scan, "function");
  assert.equal(typeof instance.destroy, "function");
  instance.destroy();
});
