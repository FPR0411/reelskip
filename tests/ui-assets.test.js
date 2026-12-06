import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { playerAssetsSource } from "../scripts/build-ui-assets.js";
import { Resvg } from "@resvg/resvg-js";
import { JSDOM } from "jsdom";
import vm from "node:vm";
import { BUILD_VERSION } from "../extension/lib/constants.js";

test("checked-in player assets exactly match shared popup, styles and reviewed icons", async () => {
  const actual = await readFile(new URL("../extension/player-assets.js", import.meta.url), "utf8");
  assert.equal(actual, await playerAssetsSource());
});

test("manifest, package metadata and settings UI share the release version", async () => {
  const json = async (file) =>
    JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), "utf8"));
  const manifest = await json("extension/manifest.json");
  const pkg = await json("package.json");
  const lock = await json("package-lock.json");
  assert.equal(manifest.version, BUILD_VERSION);
  assert.equal(pkg.version, BUILD_VERSION);
  assert.equal(lock.version, BUILD_VERSION);
  assert.equal(lock.packages[""].version, BUILD_VERSION);
  const html = await readFile(new URL("../extension/options.html", import.meta.url), "utf8");
  assert.ok(html.includes(`v${BUILD_VERSION} beta · Chrome 扩展`));
  assert.equal(manifest.version_name, `${BUILD_VERSION} beta`);
});

test("player content script runs on standard video, playlist and concrete bangumi routes", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(manifest.content_scripts[0].matches, [
    "https://www.bilibili.com/video/*",
    "https://www.bilibili.com/list/*",
    "https://www.bilibili.com/bangumi/play/*",
  ]);
});

test("the beta release states the study-only scope on every surface a user sees", async () => {
  const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
  const manifest = JSON.parse(await read("extension/manifest.json"));
  assert.match(manifest.description, /仅供学习交流使用/);
  assert.match(await read("extension/options.html"), /仅供学习交流使用/);
  assert.match(await read("README.md"), /仅供学习交流使用/);
  for (const page of ["server/site/index.html", "server/site/privacy.html"]) {
    const html = await read(page);
    const footer = html.slice(html.indexOf("<footer"));
    assert.match(footer, /本项目仅供学习交流使用，请勿用于商业用途。/, page);
  }
});

test("extension and website icons reproduce the approved SVG", async () => {
  const svg = await readFile(new URL("../store/icons/reelskip-logo.svg", import.meta.url), "utf8");
  for (const size of [16, 32, 48, 128]) {
    assert.deepEqual(
      await readFile(new URL(`../extension/icons/icon-${size}.png`, import.meta.url)),
      new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng(),
    );
  }
  for (const file of ["extension/icons/icon.svg", "server/site/assets/site-icon.svg"]) {
    assert.equal(await readFile(new URL(`../${file}`, import.meta.url), "utf8"), svg);
  }
  assert.doesNotMatch(svg, /<script|<foreignObject/);
  const options = await readFile(new URL("../extension/options.html", import.meta.url), "utf8");
  assert.equal(
    (options.match(/type="checkbox"/g) || []).length,
    (options.match(/role="switch"/g) || []).length,
  );
  assert.doesNotMatch(options, /默认关闭|默认开启|id="save"/);
});

test("project links use the home icon in desktop and mobile settings and shared assets", async () => {
  const dom = new JSDOM(
    await readFile(new URL("../extension/options.html", import.meta.url), "utf8"),
  );
  for (const selector of [".sidebar-links", ".mobile-project-links"]) {
    const links = dom.window.document.querySelector(selector).querySelectorAll("a");
    assert.equal(links.length, 1);
    const icon = links[0].querySelector("img");
    assert.equal(icon.getAttribute("src"), "icons/link-home.svg");
    assert.equal(icon.getAttribute("alt"), "");
    assert.equal(links[0].target, "_blank");
    assert.match(links[0].rel, /noopener/);
    assert.doesNotMatch(links[0].textContent, /↗/);
  }
  const sandbox = {};
  vm.runInNewContext(await playerAssetsSource(), sandbox);
  assert.equal(
    sandbox.ReelSkipPlayerAssets.homeIcon,
    await readFile(new URL("../extension/icons/link-home.svg", import.meta.url), "utf8"),
  );
  assert.equal("githubIcon" in sandbox.ReelSkipPlayerAssets, false);
  dom.window.close();
});
