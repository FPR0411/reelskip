# 第三方依赖与素材来源

本文件记录 ReelSkip 使用到的全部第三方组件、素材与参考资料，作为 GPL-3.0 分发时的第三方许可索引。

统计口径：

- 覆盖开发依赖、随扩展包分发的运行时组件、图标与图片素材，以及调研阶段参考过的同类项目。
- 包含已经删库或停止维护的上游项目，标注为「已删除 / 不可访问」。
- 不包含本项目自行编写的功能代码。
- 许可证以各上游仓库与包元数据为准；本表是索引，具体条款以随包分发的许可原文为准。

## 零、本项目自身的许可与上游许可

- 本项目自身代码以 **GPL-3.0-only** 分发，全文见根 `LICENSE` 与 `extension/LICENSE`（两份必须一致）。
- 本项目基于一个 **MIT** 许可的上游项目改写。MIT 要求在所有副本中保留原版权声明与许可原文，
  因此上游条款完整保留在根 `LICENSE-UPSTREAM` 与 `extension/LICENSE-UPSTREAM`（两份必须一致，
  并随扩展包分发）。GPL-3.0 覆盖本项目自身代码，不改变上游代码与 MIT 许可的效力。
- 下列各节记录第三方依赖、随包运行时组件、素材与调研参考，作为分发时的许可索引。

## 一、开发依赖（package.json）

构建、检查与测试使用，不进入扩展发布包。`package-lock.json` 共 163 个包，全部为 `devDependencies`，生产依赖为 0。

### 直接依赖

| 包                       | 版本    | 许可证         | 用途                                |
| ------------------------ | ------- | -------------- | ----------------------------------- |
| `@eslint/js`             | 10.0.1  | MIT            | ESLint 官方规则集                   |
| `@resvg/resvg-js`        | 2.6.2   | **MPL-2.0**    | 把 Logo SVG 渲染成 16/32/48/128 PNG |
| `esbuild`                | 0.28.2  | MIT            | 构建工具                            |
| `eslint`                 | 10.11.0 | MIT            | 代码检查                            |
| `eslint-config-prettier` | 10.1.8  | MIT            | 关闭与 Prettier 冲突的规则          |
| `fake-indexeddb`         | 6.2.5   | **Apache-2.0** | 测试环境的 IndexedDB 实现           |
| `globals`                | 17.12.0 | MIT            | ESLint 全局变量定义                 |
| `jsdom`                  | 28.0.0  | MIT            | 内容脚本与站点的 DOM 测试环境       |
| `prettier`               | 3.9.9   | MIT            | 统一排版                            |

### 传递依赖许可证分布

| 许可证        | 数量 | 代表包                                                                                                     |
| ------------- | ---- | ---------------------------------------------------------------------------------------------------------- |
| MIT           | 115  | `esbuild` 各平台二进制、`eslint` 生态多数包、`jsdom` 依赖                                                  |
| Apache-2.0    | 14   | `@eslint/config-array`、`@eslint/core`、`@humanfs/*`、`fake-indexeddb`、`xml-name-validator`               |
| MPL-2.0       | 13   | `@resvg/resvg-js` 及其 12 个平台子包                                                                       |
| BSD-2-Clause  | 8    | `entities`、`eslint-scope`、`espree`、`esrecurse`、`estraverse`、`esutils`、`uri-js`、`webidl-conversions` |
| ISC           | 5    | `flatted`、`glob-parent`、`isexe`、`saxes`、`which`                                                        |
| BSD-3-Clause  | 3    | `esquery`、`source-map-js`、`tough-cookie`                                                                 |
| MIT-0         | 2    | `@csstools/color-helpers`、`@csstools/css-syntax-patches-for-csstree`                                      |
| BlueOak-1.0.0 | 2    | `lru-cache`、`minimatch`                                                                                   |
| CC0-1.0       | 1    | `mdn-data`                                                                                                 |

需要留意：`@resvg/resvg-js`（MPL-2.0）仅用于开发期生成图标，不随扩展分发；`fake-indexeddb`（Apache-2.0）仅用于测试。

## 二、随扩展包分发的运行时组件

这些组件被打进 `extension/` 并随发布包分发，许可原文保留在包内。

| 组件                      | 版本       | 许可证                            | 位置                                                              | 来源                                                                                   |
| ------------------------- | ---------- | --------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| sherpa-onnx               | 1.12.20    | Apache-2.0                        | `extension/asr/vendor/LICENSE`                                    | <https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.20>                          |
| ONNX Runtime WASM SIMD    | 1.17.1     | MIT                               | `extension/asr/vendor/ONNXRUNTIME-LICENSE`、`ONNXRUNTIME-NOTICES` | 由 sherpa-onnx 的 `cmake/onnxruntime-wasm-simd.cmake` 固定版本                         |
| Silero VAD                | —          | MIT（Silero Team）                | `extension/asr/vendor/SILERO-LICENSE`                             | <https://github.com/snakers4/silero-vad>                                               |
| SenseVoiceSmall INT8 权重 | 2024-07-17 | FunASR 模型条款（独立于源码许可） | `extension/asr/vendor/FUNASR-MODEL-LICENSE`                       | <https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17> |

模型权重不随包分发，首次使用时按需下载；`extension/lib/asr-config.js` 固定了 SHA-256 校验值，`extension/asr/vendor/provenance.json` 记录随包字节的来源。完整说明见 `extension/asr/vendor/NOTICE.md`。

## 三、图标与图片素材

| 素材                 | 许可证     | 位置                              | 来源与改动                                                              |
| -------------------- | ---------- | --------------------------------- | ----------------------------------------------------------------------- |
| 项目 Logo            | 本项目设计 | `store/icons/reelskip-logo.svg`   | 蓝渐变圆角方块 + 白色播放键 + 金色跳过箭头 + 进度条，全部为自绘几何路径 |
| 播放器入口图标       | 本项目设计 | `extension/icons/player-icon.svg` | 单色 `currentColor`                                                     |
| 设置分区图标（6 枚） | 本项目设计 | `extension/icons/section-*.svg`   | 24px 线性图标                                                           |
| 首页链接图标         | 本项目设计 | `extension/icons/link-home.svg`   | 房子轮廓                                                                |

### 早期图标来源（已不再使用）

项目早期版本曾使用 Lucide 的 `tv` 图标（ISC，继承 Feather 的 MIT）作为扩展图标，并使用 GitHub Octicons 的 `mark-github-16`（MIT，GitHub Inc.）作为项目链接图标。当前 Logo 与项目链接图标均已改为自绘，相关 SVG 与许可注释随旧文件一并移除，此处保留记录。

## 四、调研参考项目

功能设计阶段的同类项目参考，未复制代码。其中部分上游已删除或不可访问，一并记录。

| 项目                                                                                      | 状态       | 参考内容                                  |
| ----------------------------------------------------------------------------------------- | ---------- | ----------------------------------------- |
| [hanydd/BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)             | 活跃       | B站播放器交互、社区标记机制、项目展示方式 |
| [qingmeng1/bilijump-ai](https://github.com/qingmeng1/bilijump-ai)                         | **已删库** | AI 识别广告片段的整体思路                 |
| [chemhunter/skipad](https://github.com/chemhunter/skipad)                                 | 活跃       | 广告跳过方案与命名参考                    |
| [ccBilly-aipm/bilibili-ai-subtitle](https://github.com/ccBilly-aipm/bilibili-ai-subtitle) | 活跃       | 字幕获取与处理流程                        |

## 五、模型与服务

| 服务                                                  | 用途         | 条款                                                         |
| ----------------------------------------------------- | ------------ | ------------------------------------------------------------ |
| DeepSeek API（默认服务商，默认模型 `deepseek-flash`） | 广告片段识别 | 由用户自备 API Key，按其账户用量计费，适用 DeepSeek 服务条款 |
| 用户自选的 OpenAI 兼容服务                            | 广告片段识别 | 由用户自填地址与模型名，按其账户用量计费，适用该服务商的条款 |
| B站字幕接口                                           | 读取视频字幕 | 适用哔哩哔哩用户协议                                         |

本项目代码本身不调用除上述之外的第三方服务；共享缓存后端为可自部署组件，运行时只使用 Node.js 标准库（`node:http`、`node:crypto`、`node:sqlite`），无第三方 npm 运行时依赖。

## 六、维护提示

随包分发与后续维护时：

1. `extension/asr/vendor/` 下的四份许可原文与 `NOTICE.md` 必须继续随包分发。
2. 开发依赖的许可证已在第一节列明，`npm ci --ignore-scripts` 重装后可用 `npm ls --all` 复核。
3. 新增第三方组件时，同步更新本文件与对应的 NOTICE 文件。
