import assert from "node:assert/strict";
import { readFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { buildSite, SITE_FILES } from "../scripts/build-site.js";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the single install panel renders without site JavaScript", async (t) => {
  const html = await readFile(path.join(root, "server/site/index.html"), "utf8");
  const css = await readFile(path.join(root, "server/site/site.css"), "utf8");
  const dom = new JSDOM(html);
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  const panel = document.getElementById("install-chrome-panel");
  assert.ok(panel, "the Chrome install panel must be present");
  assert.equal(dom.window.getComputedStyle(panel).display, "block");
  assert.equal(document.querySelectorAll("input[name='install-method']").length, 0);
  assert.equal(document.querySelector("fieldset.install-switch"), null);
  assert.equal(document.querySelector("details.offline-install"), null);
  assert.match(panel.textContent, /chrome:\/\/extensions/);
  assert.match(panel.textContent, /导入时选择解压后的文件夹/);
  assert.equal(panel.querySelector("a.download").getAttribute("href"), "/downloads/reelskip.zip");
  assert.ok(panel.querySelector("a.download").hasAttribute("download"));
  assert.equal(
    panel.querySelector("a:not(.download)").getAttribute("href"),
    "/downloads/reelskip-{{VERSION}}.zip.sha256",
  );
  assert.deepEqual(
    [...document.querySelectorAll("script")].map((script) => script.getAttribute("src")),
    ["/stats.js?v={{ASSET_VERSION}}", "/assets/navigation.js?v={{ASSET_VERSION}}"],
  );
  for (const script of document.querySelectorAll("script")) {
    assert.equal(script.defer, true);
    assert.equal(script.textContent, "");
  }
});

test("the project publishes no third-party installation channel", async () => {
  for (const file of ["README.md", "docs/extension.md", "server/site/index.html"]) {
    const text = await readFile(path.join(root, file), "utf8");
    assert.doesNotMatch(text, /greasyfork/i, file);
    assert.doesNotMatch(text, /chrome(?:webstore|-web-store)/i, file);
    assert.doesNotMatch(text, /油猴|Tampermonkey/i, file);
  }
});
test("landing page build resolves versions and ships only explicit public assets", async (t) => {
  const tmp = path.join(root, ".tmp");
  await mkdir(tmp, { recursive: true });
  const output = await mkdtemp(path.join(tmp, "site-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const result = await buildSite(output);
  const manifest = JSON.parse(await readFile(path.join(root, "extension/manifest.json"), "utf8"));
  assert.equal(result.version, manifest.version);
  assert.deepEqual(
    result.files,
    [...SITE_FILES, "assets/icon.png"].map((file) => `site/${file}`),
  );
  const html = await readFile(path.join(output, "site", "index.html"), "utf8");
  assert.equal(html.includes("{{"), false);
  assert.ok(html.includes(manifest.version));
  assert.match(html, /name="viewport"/);
  assert.equal(/\son\w+=|<iframe\b/i.test(html), false);
  const dom = new JSDOM(html);
  const scripts = [...dom.window.document.querySelectorAll("script")];
  assert.equal(scripts.length, 2);
  for (const script of scripts) {
    assert.ok(
      [
        `/stats.js?v=${result.assetVersion}`,
        `/assets/navigation.js?v=${result.assetVersion}`,
      ].includes(script.getAttribute("src")),
    );
    assert.equal(script.textContent, "");
  }
  dom.window.close();
  for (const [, resource] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
    if (
      resource.startsWith("https:") ||
      resource.startsWith("/downloads/") ||
      resource.split(/[?#]/)[0] === "/" ||
      resource === "/healthz"
    ) {
      continue;
    }
    const target = resource.split(/[?#]/)[0].slice(1);
    assert.ok((await readFile(path.join(output, "site", target))).length > 0, resource);
  }
  assert.deepEqual((await readdir(path.join(output, "site"))).sort(), [
    "assets",
    "index.html",
    "privacy.html",
    "site.css",
    "stats.js",
  ]);
});

test("site download links match extension settings", async () => {
  const home = await readFile(path.join(root, "server/site/index.html"), "utf8");
  assert.match(home, /\/downloads\/reelskip-\{\{VERSION\}\}\.zip/);
  assert.match(home, /href="\/downloads\/reelskip\.zip" download/);
  assert.match(home, /导入时选择解压后的文件夹/);
  assert.ok(home.indexOf('id="install"') < home.indexOf('class="screenshots"'));
  assert.match(home, /chrome:\/\/extensions/);
  assert.match(home, /默认上传/);
  assert.match(home, /单独关闭自动上传/);
  assert.match(home, /<h1 id="overview-title">流媒体广告跳过扩展<\/h1>/);
  assert.match(home, /实际效果/);
  assert.equal(/工作方式示意|把时间，|观看节奏|把注意力/.test(home), false);
});

test("site publishes identical versioned and stable download bytes with matching checksums", async (t) => {
  const tmp = path.join(root, ".tmp");
  await mkdir(tmp, { recursive: true });
  const output = await mkdtemp(path.join(tmp, "site-download-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  // Byte-copy fixture; deploy.ps1 separately verifies a real ZIP against extension sources.
  const bytes = Buffer.from("synthetic archive bytes for download-copy regression");
  const input = path.join(output, "input.zip");
  await writeFile(input, bytes);
  const result = await buildSite(output, input);
  const hash = createHash("sha256").update(bytes).digest("hex");
  for (const name of [`reelskip-${result.version}.zip`, "reelskip.zip"]) {
    const file = `site/downloads/${name}`;
    assert.ok(result.files.includes(file));
    assert.deepEqual(await readFile(path.join(output, file)), bytes);
    assert.equal(await readFile(path.join(output, `${file}.sha256`), "utf8"), `${hash}  ${name}\n`);
  }
});

test("site-only build preserves the selected published ZIP version and emits no downloads", async (t) => {
  const output = await mkdtemp(path.join(root, ".tmp", "site-only-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const result = await buildSite(output, undefined, { version: "0.1.6" });
  assert.equal(result.version, "0.1.6");
  assert.equal(
    result.files.some((file) => file.includes("downloads/")),
    false,
  );
  const home = await readFile(path.join(output, "site/index.html"), "utf8");
  assert.match(home, /reelskip-0\.1\.6\.zip\.sha256/);
  assert.equal(
    result.files.some((file) => /results\.(html|js)$/.test(file)),
    false,
  );
  const installer = await readFile(path.join(root, "server/deploy/site.sh"), "utf8");
  assert.match(installer, /cmp "\$previous\/site\/downloads\/reelskip\.zip"/);
  assert.match(installer, /trap rollback EXIT/);
});

test("Nginx serves the landing page alongside unchanged API forwarding and limits", async () => {
  const nginx = await readFile(path.join(root, "server/deploy/nginx.conf"), "utf8");
  assert.match(nginx, /root \/srv\/reelskip\/current\/site;/);
  assert.match(nginx, /try_files \/index\.html =404/);
  assert.match(nginx, /location \/v1\//);
  assert.match(nginx, /client_max_body_size 64k/);
  assert.match(nginx, /proxy_set_header X-Real-IP \$remote_addr/);
  assert.match(nginx, /location = \/healthz/);
  assert.match(nginx, /script-src 'self'/);
  assert.match(nginx, /connect-src 'self'/);
  assert.match(nginx, /location = \/stats\.js/);
  assert.doesNotMatch(nginx, /unsafe-inline|unsafe-eval/);
  for (const name of ["reelskip.zip", "reelskip.zip.sha256"]) {
    const start = nginx.indexOf(`location = /downloads/${name} {`);
    assert.ok(start >= 0);
    assert.ok(nginx.slice(start, start + 180).includes("expires -1;"));
  }
  const installer = await readFile(path.join(root, "server/deploy/install.sh"), "utf8");
  for (const file of [...SITE_FILES, "assets/icon.png"]) {
    assert.ok(installer.includes(`site/${file}`));
  }
  assert.match(installer, /Landing page readiness check failed/);
  assert.ok(installer.includes("site/downloads/reelskip.zip|site/downloads/reelskip.zip.sha256"));
  assert.ok(installer.includes('"$previous_release/site/downloads"/reelskip-*.zip*'));
  assert.ok(
    installer.includes('cp -p -- "$old_download" "$release_dir/site/downloads/$download_name"'),
  );
  assert.ok(installer.includes("[[ ! -e $release_dir/site/downloads/$download_name ]]"));
});

test("home statistics request only public aggregates and render numbers with textContent", async (t) => {
  const html = await readFile(path.join(root, "server/site/index.html"), "utf8");
  const source = await readFile(path.join(root, "server/site/stats.js"), "utf8");
  const valid = {
    schema_version: 1,
    basis: "latest-active-per-video-part-ad-duration",
    cached_videos: 1234,
    saved_seconds: 3661.9,
  };
  const cases = [
    { data: valid, videos: "1,234 个", saved: "1 小时 1 分 1 秒" },
    { data: { ...valid, cached_videos: 0, saved_seconds: 0 }, videos: "0 个", saved: "0 秒" },
    { data: { ...valid, saved_seconds: 59.999 }, videos: "1,234 个", saved: "59 秒" },
    { data: { ...valid, saved_seconds: -1 } },
    { data: { ...valid, cached_videos: '<img src=x onerror="alert(1)">' } },
    { data: { ...valid, basis: "other" } },
    { data: { ...valid, schema_version: 2 } },
    { status: 503 },
    { error: true },
  ];
  for (const item of cases) {
    const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://cache.example.com/" });
    t.after(() => dom.window.close());
    dom.window.AbortSignal = AbortSignal;
    let calls = 0;
    dom.window.fetch = async (url, options) => {
      calls++;
      assert.equal(url, "/v1/stats");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers, undefined);
      if (item.error) {
        throw new Error("Simulated network error");
      }
      return { ok: item.status !== 503, json: async () => item.data };
    };
    await dom.window.eval(source);
    const document = dom.window.document;
    assert.equal(calls, 1);
    assert.equal(document.getElementById("stats-videos").textContent, item.videos || "—");
    assert.equal(document.getElementById("stats-saved").textContent, item.saved || "—");
    assert.match(
      document.getElementById("stats-status").textContent,
      item.saved ? /各计一次/ : /暂时不可用/,
    );
    assert.equal(document.querySelectorAll(".cache-statistics img").length, 0);
  }
});

test("site theme navigation icons and real demo links are present", async () => {
  const css = await readFile(new URL("../server/site/site.css", import.meta.url), "utf8");
  assert.match(css, /--link: #245fd5/);
  assert.doesNotMatch(css, /#156a54|#16634f|#eef7f3|#0e4f3e/);
  const dom = new JSDOM(
    await readFile(new URL("../server/site/index.html", import.meta.url), "utf8"),
  );
  const links = [...dom.window.document.querySelectorAll(".site-header nav a")];
  assert.equal(links.length, 3);
  assert.equal(dom.window.document.querySelectorAll('a[href*="/results"]').length, 0);
  for (const link of links) {
    assert.ok(link.querySelector('svg[aria-hidden="true"]'));
  }
  const demo = dom.window.document.querySelector(".demo-result");
  assert.match(demo.textContent, /转转/);
  assert.match(demo.textContent, /0\.98/);
  assert.match(demo.textContent, /35\.492/);
  assert.ok(demo.querySelector('a[href="https://www.bilibili.com/video/BV1pFUDBKE8X/?t=167"]'));
  dom.window.close();
});

test("homepage branding uses the reviewed icon with cache-busted URLs", async () => {
  const dom = new JSDOM(await readFile(path.join(root, "server/site/index.html"), "utf8"));
  const { document } = dom.window;
  for (const image of document.querySelectorAll(".brand img, .intro-icon")) {
    assert.equal(image.getAttribute("src"), "/assets/site-icon.svg?v={{ASSET_VERSION}}");
  }
  assert.equal(
    document.querySelector('link[rel="icon"]').getAttribute("href"),
    "/assets/site-icon.svg?v={{ASSET_VERSION}}",
  );
  assert.ok(document.querySelector(".intro .intro-icon"));
  dom.window.close();
  assert.equal(
    await readFile(path.join(root, "server/site/assets/site-icon.svg"), "utf8"),
    await readFile(path.join(root, "store/icons/reelskip-logo.svg"), "utf8"),
  );
});
