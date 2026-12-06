# ReelSkip 商店发布素材

## 文件对应关系

| 文件或目录                               | 使用位置                 |
| ---------------------------------------- | ------------------------ |
| `extension/*.zip`                        | 商店后台上传扩展程序 ZIP |
| `images/icon-128.png`                    | 商店图标                 |
| `images/promo-small-440x280.png`         | 小型宣传图               |
| `images/promo-marquee-1400x560.png`      | 可选横幅                 |
| `screenshots/01-ad-markers-1280x800.png` | 第 1 张功能截图          |
| `screenshots/02-auto-skip-1280x800.png`  | 第 2 张功能截图          |
| `screenshot-notes.md`                    | 图片来源与使用说明       |
| `SHA256SUMS.txt`                         | 素材完整性校验           |

整体素材 ZIP 用于下载和整理。上传扩展条目时，选择解压后 `extension/` 中的程序 ZIP；图片和文案填写到对应字段。

## 发布前最后核对

1. 部署 `server/site/privacy.html` 隐私与数据说明页，确认线上可访问后，在商店后台填写该 URL。
2. 核对截图中第三方视频画面的使用权限，必要时替换成已授权视频的实拍截图。
3. 权限说明按实际 `manifest.json` 填写：`offscreen`、`unlimitedStorage` 与 `declarativeNetRequestWithHostAccess`。
4. 确认隐私披露与实际运营一致，并确认扩展包内 `LICENSE`（GPL-3.0）、`LICENSE-UPSTREAM`（上游 MIT 原文）与第三方许可原文齐全后提交审核。

本素材包准备了文件和填写草稿，公开部署、账户设置和提交审核由发布者确认执行。
