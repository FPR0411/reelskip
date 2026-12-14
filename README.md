<p align="center">
  <img src="store/icons/reelskip-logo.svg" width="96" height="96" alt="ReelSkip 蓝色播放键与金色跳过箭头图标" />
</p>

<h1 align="center">ReelSkip</h1>

<p align="center"><strong>在 B 站原生进度条上看见植入广告，想跳过时再跳。</strong></p>
<p align="center">Chrome 120+ · Manifest V3 · 0.2.0 B</p>

<div align="center">

**[下载扩展 ZIP](https://github.com/FPR0411/reelskip/releases/download/v0.2.0/reelskip-extension.zip)** · [官网](https://reelskip.stackferry.xyz) · [安装](#安装) · [使用说明](docs/extension.md) · [更新日志](docs/releases/0.2.0.md)

</div>

ReelSkip 标记的是 UP 主剪进视频里的口播、赞助和商品推广。它根据字幕定位广告的起止时间，不会改写视频文件。你可以先听一听广告前后的内容，再决定是否跳过。如果跳过了想看的部分，点「撤销跳过」就能返回。

**第一次用，不必先填 API Key。** 打开视频后，扩展先找已有标记。命中共享缓存就能直接使用；没有结果时，你再决定是否用自己的模型识别。

> [!NOTE]
> 本项目仅供学习交流使用，请勿用于商业用途。模型可能把正常讨论误判为广告。自动分析、自动跳过默认都关闭，建议先试听几段再开启。

## 实际效果

![ReelSkip 在 B 站原生进度条上标出广告起止位置](server/site/assets/ad-markers.png)

[打开示例视频](https://www.bilibili.com/video/BV117tb6hEd3/) · 在工具栏点开 ReelSkip，查看每段广告的时间和识别依据。

**怎样看进度条？** 金色表示符合自动跳过条件，橙色表示仅标记，蓝色表示人工修正。打开面板就能看到原因，随时可以试听或手动跳过。

从 0.2.0 起，有匹配字幕时，即使评分很高，片段中连续 8 秒没有字幕，或片段长达 15 秒且字幕覆盖不足一半，扩展也会保留这段内容。这样能减少误跳，也可能让你多看几秒无对白的广告。[查看离线对照与局限](prompt/experiments/offline-skip-review.md)

## 功能

| 你想做什么               | 怎样使用                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| 只看标记，自己决定跳不跳 | 保持自动跳过关闭。通过「边界试听」核对起止位置，播放到广告时手动跳过。                           |
| 连续看合集               | 开启自动跳过。进度条会标出候选区间，只有符合置信度和时长条件的片段才会自动跳过。                 |
| 找到长视频里关心的内容   | 在识别前打开「分段总结」，一次请求同时生成章节提纲和广告标记。点击章节即可定位。                 |
| 视频没有字幕             | 可选本地语音转写。音频在本机处理；如果再用云端模型识别，转写文本会发给你选择的服务商。           |
| 标记不准                 | 手动调整边界或标记为无广告，再按需提交纠错。选择「报告错误并重新分析」会调用模型，可能产生费用。 |
| 留存字幕和标记           | 展开字幕后可导出 SRT；广告区间可导出 CSV，JSON 可包含已读取的字幕。切换分 P 前请先保存草稿。     |

## 安装

### Chrome 扩展

1. 在 [GitHub Releases](https://github.com/FPR0411/reelskip/releases/tag/v0.2.0) 下载 **`reelskip-extension.zip`**，解压到固定目录。不要选 GitHub 自动生成的源码压缩包。
2. 打开 `chrome://extensions`，开启「开发者模式」，点击「加载已解压的扩展程序」。
3. 选择**直接包含 `manifest.json` 的目录**。如果你克隆了仓库，请选 `extension/`。日常使用不需要安装 Node.js。
4. 在浏览器工具栏固定 ReelSkip，刷新已打开的 B 站视频页。点击扩展图标，查看标记来源和时间段。

### 第一次识别

- **只用共享缓存**：保留「查询共享缓存」，不填 Key。没有命中时不会替你购买或调用模型服务。「0 段广告」表示已有识别结果，和「没有缓存」不同。
- **自己识别新视频**：在设置页选择服务商和模型，填写个人 API Key，确认字幕发送授权，再点「分析当前视频」。只想本机保存结果，可先关闭「允许上传」。
- **遇到长视频**：没有可用标记时，视频超过 40 分钟或字幕正文超过 12 万字符，视频页会主动询问。点「暂不识别」不会为这次分析调用 AI。

### 更新

**手动更新**：先备份原目录，用新版 ZIP 的内容替换原文件，保留原路径。到扩展管理页点「重新加载」，再刷新视频页。换用其他目录可能需要重新配置设置。

<details>
<summary>Windows 脚本安装与升级（从仓库运行）</summary>

请保留 `scripts/extension-package.ps1`。下面的示例在仓库根目录运行，`-InstallDir` 应指向你的扩展目录。

```powershell
# 首次安装；之后在扩展管理页手动加载该目录
.\scripts\install-extension.ps1 -InstallDir "$env:LOCALAPPDATA\ReelSkip"

# 只查看候选版本，不下载或校验文件
.\scripts\update-extension.ps1 -InstallDir "$env:LOCALAPPDATA\ReelSkip" -DryRun

# 更新已有安装
.\scripts\update-extension.ps1 -InstallDir "$env:LOCALAPPDATA\ReelSkip"
```

脚本按发布时间选择包含扩展 ZIP 的最新非草稿版本（含预发布）。下载后核对 GitHub 提供的 SHA-256。摘要缺失或不符、清单无效、版本降低时停止更新。允许同版本热修复，但拒绝已知的旧版 0.1.6.1 B 安装包。更新成功后，旧目录保留在同级 `.bak-` 备份中。

</details>

## 使用

### 默认设置

| 设置         | 首次使用默认值  | 作用                                               |
| ------------ | --------------- | -------------------------------------------------- |
| 自动分析     | 关闭            | 开启后，对前台视频中尚无缓存的内容自动发起识别     |
| 自动跳过     | 关闭            | 开启后跳过符合阈值的广告，默认自评分阈值为 `0.90`  |
| 分段总结     | 关闭            | 开启后额外生成全片分段提纲，广告单独列出并照旧跳过 |
| 本地转写     | 关闭，2路CPU    | 开启后无字幕时按需转写，可选1/2/4/6/8路并发        |
| 短视频豁免   | 关闭，预设3分钟 | 开启后严格按视频时长小于设定分钟数豁免             |
| 查询共享缓存 | 开启            | 本地未命中时查询内置线上服务                       |
| 允许上传     | 开启            | 自动上传和手动上传的总开关                         |
| 自动上传     | 开启            | 新分析结果保存本地后自动提交一次                   |

如果模型请求发出后超时、后台中断或结果校验失败，服务商仍可能计费。自发起请求起 10 分钟内，同一视频分 P、字幕、模型和提示词版本不会自动重复请求。刷新不会延长时间，已有缓存仍可使用。可以立即手动重试，但可能再次计费。保护期结束后不会定时发起请求，只在下次触发自动分析时重新检查。

关闭「分析完成后自动上传到共享缓存」后，仍可在弹窗手动上传。原有的上传总开关关闭设置会继续生效。

### 可选的本地语音转写

全部字幕轨道不可用时，可以开启 SenseVoiceSmall INT8 本地转写。首次按需下载约239MB模型，在本机CPU运行，默认2路并发；设置页可提前下载并选择 HF-Mirror 镜像或 Hugging Face 原站，两个源提供同一份模型快照，下载后统一校验SHA-256。

已开启本地转写时，空Key模式也可手动转写后匹配共享缓存。转写文本只留在本机，不会上传到共享服务，音频在本机处理。详见 [ASR说明](docs/asr-trial.md)。

### 当前识别版本

扩展内置两套提示词，按「分段总结」开关二选一。关闭时使用仅广告JSON提示词（`ad-cues-v7-json`）：输入标题与编号字幕，输出连续广告段落，再由客户端绑定时间戳。打开时改用分段提纲提示词（`outline-v1-json`）：同一次请求返回全片连续语义段（每段标题与摘要）与广告段落，客户端分别校验并绑定时间戳。默认模型为 `deepseek-flash`，可在设置中改成所选服务商的任意模型名。广告提示词经过固定1000条社区样本对照测试，详见 [0.1.9更新说明](docs/releases/0.1.9.md) 与 [评测报告](prompt/experiments/expanded-1000-json-v2-2026-10-02.md)。

两套提示词使用不同的缓存标识，分别积累，已有Key、设置和记录保留。共享缓存同时接受仅广告版本与分段提纲版本，两者按提示词版本独立存储、互不覆盖；后端兼容v1–v7与`outline-v1-json`。设置页缓存列表提供10／20／50条分页。实验用Qwen模型继续保留在独立POC。

### 缓存和识别流程

1. 打开或切换视频时，核对 BV、分 P、CID 和时长，先检查短视频豁免，再按中文、英文、其他语言读取字幕；无字幕时按设置使用本地ASR字幕缓存或转写。
2. 以视频标识、字幕指纹、模型和提示词版本查询本地缓存，未命中时再查询共享缓存。弹窗中的「读取线上缓存」可以主动刷新线上结果。
3. 新分析使用个人 Key 直接请求所选服务商（默认 `deepseek-flash`）。模型返回广告起止句编号，插件结合原始字幕时间轴校验并生成跳过区间。开启分段总结时，同一次请求还会返回全片分段提纲，段落与广告互不重叠。
4. 有效结果先保存本地，再按当前设置自动上传。**0 段广告同样是有效缓存结果**。上传失败时保留本地标记，并提示手动重试。

新分析由所选服务商按个人 API 账户用量计费；缓存命中时复用已有结果。「重新分析（再次计费）」会发起新的模型请求。
字幕覆盖率、字幕质量和模型判断会影响准确度；自评分适合配合试听与撤销核对。

## 自部署共享服务与官网

共享后端使用 Node 原生 HTTP 与 SQLite，运行时依赖 Node 标准库。执行：

```sh
npm run server
```

默认监听`127.0.0.1:8788`，数据保存在`data/shared-cache.sqlite`。提供健康检查、共享标记查询与提交。
同一来源 IP 两次提交放行至少间隔 1000ms；IPv6 按 `/64` 网段统计。

当前共享规则是结构校验合格的首条提交直接发布，同键相同内容幂等返回，差异内容返回 `409`；维护者可以撤销记录。
这套风控用于控制提交频率，标记准确性依赖识别结果与后续反馈。

官网位于 `server/site/`，使用静态 HTML/CSS，由 Nginx 托管；缓存 API 继续转发到 Node。
公开站点包含介绍页、真实视频截图和备用扩展 ZIP 入口。

```powershell
# 核验、打包扩展，并构建、部署官网和共享服务
npm run deploy:server

# 仅构建官网；传入已生成的扩展 ZIP
npm run build:site -- dist/<扩展上传包>.zip
```

`deploy:server` 的 SSH 目标与目录使用本项目的部署配置。部署到自己的机器前，按 [部署说明](server/DEPLOYMENT.md) 调整配置。
部署脚本会逐文件核对扩展 ZIP、校验部署包哈希，保留独立版本和失败回滚路径。
服务配置、IP 限流、管理命令见 [后端说明](server/README.md)。

## 数据与隐私

个人 Key 保存在本机扩展存储中，模型请求将当前视频标题和字幕发送给所选服务商。
ASR音频在本机CPU处理，转写字幕按相同授权发送给所选服务商。语音模型不由本项目服务器托管，扩展固定从 Hugging Face 原站或其镜像下载同一份快照，下载后核对SHA-256并保存至浏览器CacheStorage。所选下载站点及其CDN接收必要网络连接信息，Chrome按需申请第三方源域名权限。Chrome的JS/WASM随包分发。
线上查询默认开启，发送视频标识、字幕指纹、模型与提示词版本；新分析结果默认自动上传视频信息、标记与有限证据，开启「分段总结」时还会上传分段提纲（起止时间、标题与摘要）与视频主题，以及分析模型名称与各段置信度；不会上传字幕正文与任何个人数据。报告共享错误时，插件会用本机已授权的 AI 重分析，并上传被报告记录的身份字段和新候选，完整字幕不会上传；报告候选等待云端维护审核，不会自动覆盖旧缓存。设置中可单独关闭自动上传，关闭「允许上传」总开关会同时关闭常规自动与手动上传及错误报告提交。共享令牌按域名绑定，候选上传采用字段白名单。

每段标记只上传区间边界、品牌、置信度、判断理由与证据编号，不上传证据句正文。API Key 与页面登录会话分别用于各自的认证链路。
共享服务记录来源 IP 与提交次数，计数保留最近 7 个 UTC 日期。

完整的收集范围、发送目标、保留期限与关闭方式见 [隐私与数据说明](server/site/privacy.html)，
该页面随官网一起发布，是浏览器扩展商店与代码托管平台要求的数据处理声明。

## 开发

本地Prompt评测环境：`npm run prompt`（也可用`npm run lab`），打开 `http://127.0.0.1:43820/`。
代码、测试与使用说明集中在`prompt/`；支持平均IoU、正文误跳率、广告遗漏率及新旧批次逐视频回归对比。
有效字幕数据和运行记录保存在Git忽略的`prompt/data/`与`prompt/runs/`。详见 [使用说明](prompt/README.md) 与
[首轮现有prompt审计](docs/testing/prompt-lab-audit-2026-10-02.md)。

使用 Node.js 22.13+ 的 22.x 或 Node.js 24+。

```powershell
npm ci --ignore-scripts
npm run lint
npm run lint:fix
npm run format
npm run format:check
npm test
npm run verify
npm run pack
npm run pack:store
```

- `lint` 检查全部项目 JavaScript，包括扩展、正式测试、开发工具及配置文件。
- `lint:fix` 自动修复可处理的 ESLint 问题，`format` 统一 JS、JSON、HTML、CSS 和 Markdown 排版。
- `verify` 顺序执行 ESLint、格式检查、扩展资源/CSP/凭据检查和正式回归测试。
- `pack` / `pack:store` 先运行 `verify`，再把 `extension/` 打包到 `dist/`，生成 ZIP 与 SHA-256 文件。后端和官网独立部署。
- 依赖、临时脚本、本地数据和生成产物按配置隔离于正式检查范围。

临时接口探测和人工浏览器验证脚本统一放入 `.tmp/`；长期回归用例保留在 `tests/`。
完整约定见 [AGENTS.md](AGENTS.md)。

### 项目结构

```text
extension/           Chrome 扩展运行代码、页面和样式
  lib/               字幕、模型、缓存、校验及消息模块
  asr/               本地转写引擎、Worker池与随包JS/WASM资源
tests/               扩展、共享服务、官网构建与工具链回归测试
scripts/             项目检查和打包工具
prompt/              Prompt评测代码、界面、测试及本机数据
docs/                使用说明、共享协议与第三方依赖记录
  testing/           扩展回归、E2E 与历史排查记录
server/              Node HTTP + SQLite 共享缓存后端
  site/              静态官网与公开截图
store/               宣传图与可重建的交付文案
.tmp/                本机临时测试脚本和输出（Git 忽略）
dist/                打包产物（Git 忽略）
AGENTS.md            项目协作与代码格式规范
eslint.config.js     ESLint 环境和质量规则
.prettierrc.json     统一格式配置
```

### 验证状态

`npm run verify` 覆盖字幕回退、提示词与输出校验、本地ASR、资源降级、缓存与上传、播放器行为、服务端限流、统计徽章、官网构建、文档链接与第三方声明。
真实 Chrome、线上接口与模拟测试的验收范围统一收录在 [文档索引](docs/README.md)。

### 文档

- [文档索引与回归 / E2E 记录](docs/README.md)
- [扩展安装、架构和开发说明](docs/extension.md)
- [共享缓存 API 协议](docs/shared-cache-api.md)
- [后端与官网部署说明](server/DEPLOYMENT.md)
- [第三方依赖与素材来源](docs/THIRD-PARTY.md)

## 开源协议

本项目自身代码以 **GNU General Public License v3.0 only** 分发，完整条款见仓库根目录的
[LICENSE](LICENSE)，随扩展分发的副本位于 `extension/LICENSE`，两者必须保持一致。
按 GPL-3.0 要求，你可以自由运行、研究、修改和再分发本项目；分发修改版本时需保留
同样的许可、标明改动，并提供对应的完整源代码。

本项目基于 MIT 许可的上游项目改写，按 MIT 许可的要求，上游的版权声明与许可原文完整保留在
[LICENSE-UPSTREAM](LICENSE-UPSTREAM)，随扩展分发的副本位于 `extension/LICENSE-UPSTREAM`。
GPL-3.0 只覆盖本项目自身代码，不改变上游代码与 MIT 许可的效力。

随包分发的第三方组件（sherpa-onnx、ONNX Runtime、Silero VAD、SenseVoiceSmall 权重等）
仍适用各自的原始许可，许可原文随包保留在 `extension/asr/vendor/` 下。
完整清单与来源见 [第三方依赖与素材来源](docs/THIRD-PARTY.md)。

## 致谢

### 上游项目

本项目基于 [bakapiano/bilibili-skip-ad](https://github.com/bakapiano/bilibili-skip-ad) 二次开发。
上游以 MIT 许可发布，`Copyright (c) 2026 bakapiano`；上游版权声明与许可原文完整保留在
[LICENSE-UPSTREAM](LICENSE-UPSTREAM)，随扩展分发的副本位于 `extension/LICENSE-UPSTREAM`。
本项目在 MIT 允许的范围内以 GPL-3.0 分发自身代码，不改变上游代码与 MIT 许可的效力。

### 调研参考

- [小电视空降助手](https://github.com/hanydd/BilibiliSponsorBlock)：播放器交互、社区标记与项目展示。
- [bilijump-ai](https://github.com/qingmeng1/bilijump-ai)、[skipad](https://github.com/chemhunter/skipad)：广告识别与跳过方案。
- [bilibili-ai-subtitle](https://github.com/ccBilly-aipm/bilibili-ai-subtitle)：字幕获取与处理思路。

## 维护与参与

**维护 AI：GPT 6.3 Astra** · 项目负责人参与需求设计、使用反馈和问题修复。维护署名与扩展实际调用的模型相互独立，识别服务由你在设置页选择。

欢迎[提交问题](https://github.com/FPR0411/reelskip/issues)或 Pull Request。报告误跳时，请附上公开的 BV 号、分 P、实际跳过的时间段和你认为正确的边界。不要粘贴 API Key、Cookie 或含凭据的日志。开发前请阅读[项目协作规范](AGENTS.md)。
