# 参与开发

使用 Node.js 22.13+（22.x）或 Node.js 24+，在仓库根目录运行：

```sh
npm ci --ignore-scripts
npm run verify
```

浏览器直接加载 `extension/`。代码约定见 [AGENTS.md](../AGENTS.md)，模块说明见 [文档索引](../docs/README.md)。Linux 和 Windows 的 Node 22/24 CI 都运行 `verify`；Windows 额外执行 ZIP 字节一致性测试。

行为变化先补一个能复现问题的测试，再实现修复。`tests/extension/` 测浏览器逻辑，`tests/` 测服务端与工具链，`prompt/tests/` 测独立评测工具。常规测试使用固定数据和模拟服务，不调用付费模型或向生产共享缓存写入测试记录。PR 写明实测结果及未验证范围，不把 jsdom 测试称为真实浏览器验收。

只提交相关源码、固定测试和文档；不要提交 `.tmp/`、`dist/`、API Key、Cookie、私钥、私人字幕或用户数据库。安全问题见 [SECURITY.md](SECURITY.md)。

项目代码采用 GPL-3.0-only；保留 [上游 MIT 声明](../LICENSE-UPSTREAM) 和第三方许可。请确认新增代码、素材及依赖具备相容的再分发许可。

## 发布

版本需同时更新 manifest、核心常量、包元数据和设置页，并在 `docs/releases/<version>.md` 写发布说明。`npm run verify` 校验主要版本入口。确认合并到 `main` 后再创建 `v<version>` 标签。

标签工作流先跑完整 CI，再用固定 CRX 私钥构建扩展 ZIP、站点 ZIP、CRX 和 SHA-256 清单。仓库 Actions secret `REELSKIP_CRX_KEY_PEM` 必须由维护者设置为现有私钥的 PEM 内容；缺失时发布失败，绝不临时生成新密钥改变扩展 ID。自动发布使用当前 job 的 `GITHUB_TOKEN`，不需要把个人 GitHub 令牌写入仓库。

已存在的 Release 不自动删除或覆盖；重发由维护者明确处理。标签发布不部署生产服务器，也不触碰浏览器用户数据。服务器发布按 [部署文档](../server/DEPLOYMENT.md) 另行执行。
