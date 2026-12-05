// UP主 / 标签过滤名单的纯匹配回归（不读取设置、不触碰网络）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { videoAuthor, videoTags, matchFilter } from "../../extension/lib/filter.js";

const enabled = (extra = {}) => ({
  filterEnabled: true,
  filterUploaders: [],
  filterTags: [],
  ...extra,
});

test("videoAuthor reads owner.name, author and staff[0].name with trimming", () => {
  assert.equal(videoAuthor({ owner: { name: "  老番茄 " } }), "老番茄");
  assert.equal(videoAuthor({ author: "影视飓风" }), "影视飓风");
  assert.equal(videoAuthor({ staff: [{ name: "某某工作室" }] }), "某某工作室");
  assert.equal(videoAuthor({}), "");
  assert.equal(videoAuthor(null), "");
});

test("videoTags accepts string arrays, object tags and legacy fields", () => {
  assert.deepEqual(videoTags({ tagname: ["科技", "数码"] }), ["科技", "数码"]);
  assert.deepEqual(videoTags({ tags: [{ tag_name: "测评" }, { tag_name: "开箱" }] }), [
    "测评",
    "开箱",
  ]);
  assert.deepEqual(videoTags({ tag_list: ["美食"] }), ["美食"]);
  assert.deepEqual(videoTags({}), []);
  assert.deepEqual(videoTags({ tags: "not-array" }), []);
});

test("matchFilter is disabled by default and reports the first matching reason", () => {
  const meta = { owner: { name: "老番茄" }, tagname: ["科技"] };
  // 关闭时永远不命中，即便名单里有对应条目。
  assert.equal(matchFilter(meta, { filterEnabled: false, filterUploaders: ["老番茄"] }), null);
  // 开启但名单为空时不命中。
  assert.equal(matchFilter(meta, enabled()), null);
  // 命中 UP主。
  assert.match(
    matchFilter(meta, enabled({ filterUploaders: ["老番茄"] })),
    /UP主「老番茄」在过滤名单中/,
  );
  // 命中标签。
  assert.match(matchFilter(meta, enabled({ filterTags: ["科技"] })), /标签「科技」在过滤名单中/);
});

test("matchFilter normalizes case and whitespace and tolerates missing metadata", () => {
  const meta = { owner: { name: "TechReviewer" }, tags: [{ tag_name: "  Vlog " }] };
  assert.ok(matchFilter(meta, enabled({ filterUploaders: [" techreviewer "] })));
  assert.ok(matchFilter(meta, enabled({ filterTags: ["vlog"] })));
  // 缺少 owner/tags 的历史元数据也不能抛错。
  assert.equal(matchFilter({}, enabled({ filterUploaders: ["x"], filterTags: ["y"] })), null);
  assert.equal(matchFilter(undefined, enabled({ filterUploaders: ["x"] })), null);
});
