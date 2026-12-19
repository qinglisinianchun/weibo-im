# 草稿图片在本机无法预览

[Issue #42](https://github.com/someblue/weibo-im/issues/42) · 2026-12-17 · macOS 15.7 arm64，离屏 WKWebView。基线 [260551d](https://github.com/someblue/weibo-im/commit/260551d867f8b20943f87e33b782da8aed3f3c3b) 生产前端 `1x9cBpRSV7B-AWN4eqO4R`，修复版 `KBCwgQAfgMa5bjoAckqHf`。

## 同一个草稿，两个窗口

输入「封面备选」，从图片入口依次加入 Zstd TIFF、文字伪装的 PNG 和正常 PNG。后两项同名。两档窗口中，前两项原来都只显示问号，现在各自在文件名下显示「本机无法预览」，仍有移除按钮。最后一项显示鲸鱼缩略图。窄窗可横向滚动附件栏。

| 窗口 | 修复前 | 修复后 |
| --- | --- | --- |
| 1080 × 720 | ![普通窗两个问号](attachment-preview/before-normal.jpg) | ![普通窗仅前两项提示](attachment-preview/after-normal.jpg) |
| 840 × 560 | ![窄窗两个问号](attachment-preview/before-narrow.jpg) | ![窄窗两个提示与正常缩略图](attachment-preview/after-narrow.jpg) |

移除第二项，重新添加同名正常 PNG。[窄窗重选结果](attachment-preview/reselected.jpg)中只剩 TIFF 提示，两张 PNG 都解码为 20 × 20，正文未变。两档窗口单独选择零字节 PNG 均提示「封面.png 是空文件。」，附件列表为空，发送禁用。

## 为什么保留直接发送

[图片入口](../../src/components/im/MessageComposer.tsx)按扩展名或 MIME 和大小检查文件。[预览组件](../../src/components/im/ComposerAttachments.tsx)将原件的 blob URL 交给本机图片解码器，原先没有处理图片元素的 `error`。12 月 13 日专项报告的伪 PNG 与 Zstd TIFF 在本次基线和修复版中都触发 `error`，正常 PNG 和同像素的 LZW TIFF 均触发 `load`。ImageMagick 拒绝伪 PNG，却能把两个 TIFF 和正常 PNG 解出相同的 1600 字节 RGBA，SHA-256 均为 `7bd400afd8c9e60df62526a35558ba7e94bd736b12cc46d6219045618e935f90`。

本地预览失败无法证明原件已损坏。按 someblue 12 月 13 日确认的取舍，失败状态只保存在对应附件的预览组件中，卸载图片时释放 blob URL。移除后重选会产生新附件 ID。草稿校验、原图读取和发送过程沿用原逻辑。

## 官方客户端对照

目标场景为同一组图片选入聊天后、点击发送前的草稿。两端均缺少该场景的可比结果。下列历史实测只说明正常动图入口，详见[官方端同一份 GIF 对照](2026-12-09-animated-media.md#同一份-gif两种官方发件入口)。

| 客户端 | 入口及限制 | 本组样本 |
| --- | --- | --- |
| 微博 Android 16.11.2 | 历史实测从相册选原图发送 GIF。本次 dev 挂载的隔离 Android 设备为 0，未在日常模拟器中操作聊天或导入文件 | 能否选中、提示和移除均未知 |
| [官方 WebIM](https://api.weibo.com/chat/) | 历史实测从图片选择器发送 GIF。本次匿名 Chromium 加载 `app.8173ba51.js`，显示「用微博手机版扫描登录聊天」，文件输入和编辑框均为 0 | 选图后是否预览、提示或直接上传均未知 |
| 桌面 | 采用本人确认的提示、直接发送和移除重选 | 两档窗口均通过上述检查 |

## 本机请求

在重选后的草稿中移除末项，重新添加伪 PNG，再从「添加附件」依次选择 Zstd TIFF、伪 PNG。后两项显示文件图标。每个窗口只点一次发送，无二次确认。回环服务先收到正文，再按下表顺序收到五份 multipart 请求，最后草稿清空。两个版本各 12 次请求，逐项比较会话、正文、名称、类型、大小和字节摘要，记录完全相同。

| 顺序 | 文件名 | kind · MIME | 字节 | 与源文件一致的 SHA-256 |
| --- | --- | --- | ---: | --- |
| 1、4 | 封面.tiff | image、file · image/tiff | 1144 | `b0d27cbd28bf2869cb6be938f266462b7b9d62733ca8f9b49d9be564a5089c24` |
| 2 | 封面.png | image · image/png | 967 | `c2b0024ecb466fee90604b761b50ac2da3b9d1423944727593b8d330a0d08ff4` |
| 3、5 | 封面.png | image、file · image/png | 21 | `3befde65178b04f0996ee1915e37dfcedee74039343d815e0cb55a9e5b7f78de` |

仅使用虚构会话、非持久存储和回环应答。窗口不可激活且未显示，文件选择回调提供样本，输入和点击定向于页面。未操作系统剪贴板、安装版、Test B 或真实收发。Finder 面板、完整 Tauri 包、Windows 和对方收件效果未验。

## 回归与独立复验

生产构建、TypeScript 和改动文件的 ESLint 通过。无头 Chromium 通过 [2 项预览检查](../../tests/e2e/attachment-preview.spec.ts)、[2 项原图读取和排序检查](../../tests/e2e/attachment-order.spec.ts)和 [8 项动图检查](../../tests/e2e/animated-image.spec.ts)。

开发停止后，同一官方订阅的 `gpt-6.2-sol`（high）独立复验通过。复用修复版前端，两档 WKWebView 共 12 条回环记录与基线及样本一致。Chromium 首次执行时临时目录缺少 WebP 和 APNG 样本，补齐路径后 12 项全部通过。

另做交叉验证。会话 A 仅含伪 PNG 时可发送，粘贴微博原图后发送禁用，直接提交表单也没有请求。切到 B 写入正文并加入同名正常图片。模拟原图请求返回 403，只有 A 显示读取失败。回到 A 单击发送，收到的是伪 PNG 的原始字节，B 的正文和正常缩略图仍在。
