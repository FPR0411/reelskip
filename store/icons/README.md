# ReelSkip 图标

## 蓝色播放键与金色跳过箭头

源文件：[reelskip-logo.svg](reelskip-logo.svg)。该方案为本项目自绘，接入扩展与官网，线上发布沿用独立流程。

- 蓝色渐变圆角底（`#2ecbf2` → `#0a6ea8`），白色播放三角；右侧金色 chevron 表示跳过。
- 底部半透明进度条，其中一段金色区间表示被识别的广告片段。
- `viewBox="0 0 256 256"`，使用 SVG 几何路径；不含任何第三方图标素材。
- 本机预览：`dist/reelskip-logo-preview.png`；透明PNG：`dist/reelskip-logo-512.png`。
- `npm run icons`使用固定版本的开发依赖`@resvg/resvg-js`生成16／32／48／128px PNG，并同步`extension/icons/icon.svg`与官网SVG。渲染依赖仅用于开发构建。
- 播放器单色入口：[player-icon.svg](../../extension/icons/player-icon.svg)，采用`currentColor`。可访问名称由按钮提供。
- 设置分区使用本项目绘制的六枚24px线性SVG（`extension/icons/section-*.svg`），在导航和分区标题中复用。
- 项目链接使用`extension/icons/link-home.svg`房子图标。
- `npm run build:ui`从共享弹窗HTML、CSS和图标生成`extension/player-assets.js`，供内容脚本使用；该文件提交到仓库以便直接加载`extension/`。
