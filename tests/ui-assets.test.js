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
  assert.ok(html.includes(`v${BUILD_VERSION} · Chrome 扩展`));
});

test("extension and website icons reproduce the approved SVG", async () => {
  const svg = await readFile(new URL("../store/icons/skipad-logo.svg", import.meta.url), "utf8");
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
    sandbox.SkipAdPlayerAssets.homeIcon,
    await readFile(new URL("../extension/icons/link-home.svg", import.meta.url), "utf8"),
  );
  assert.equal("githubIcon" in sandbox.SkipAdPlayerAssets, false);
  dom.window.close();
});
