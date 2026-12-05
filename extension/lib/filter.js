// UP主 / 标签过滤名单。命中名单的视频直接跳过字幕读取、转写与模型分析。
// 这里只做纯匹配，不读取设置、不触碰网络，便于单元测试。
function normalize(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

// 从 B站视频元数据里取作者名与标签数组，兼容若干历史字段名。
export function videoAuthor(meta) {
  return normalize(meta?.owner?.name || meta?.author || meta?.staff?.[0]?.name || "");
}

export function videoTags(meta) {
  const raw = meta?.tagname || meta?.tags || meta?.tag_list || [];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((item) => normalize(typeof item === "string" ? item : item?.tag_name))
    .filter(Boolean);
}

// 返回命中的原因文案；未命中返回 null。
export function matchFilter(meta, settings = {}) {
  if (!settings.filterEnabled) {
    return null;
  }
  const uploaders = Array.isArray(settings.filterUploaders) ? settings.filterUploaders : [];
  const tags = Array.isArray(settings.filterTags) ? settings.filterTags : [];
  const author = videoAuthor(meta);
  if (author && uploaders.map(normalize).includes(author)) {
    return `UP主「${meta?.owner?.name || meta?.author || author}」在过滤名单中`;
  }
  const hit = videoTags(meta).find((tag) => tags.map(normalize).includes(tag));
  if (hit) {
    return `标签「${hit}」在过滤名单中`;
  }
  return null;
}
