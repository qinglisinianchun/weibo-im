# 单图和选中的文字一起粘贴

[Issue #43](https://github.com/someblue/weibo-im/issues/43) · 2026-12-17 · macOS 15.7 arm64。基线 [cc9c93c](https://github.com/someblue/weibo-im/commit/cc9c93c4f8250b91e874eb057417ce3c42bd3083) 生产构建 `fZH0O1fTFLjhjK6vC6fTt`，修复版 `GZcp8t3zJdoU1Bi3j4ki8`。

在「前旧后」中选中「旧」，一起粘贴「本周读第三章」和红蓝图。原来只有一张图，文字仍是「前旧后」。现在有一张图和「前本周读第三章后」。只粘贴带描述的图片时，「旧」仍被选中，可另贴图注。

| 离屏 WKWebView | 修复前 | 修复后 |
| --- | --- | --- |
| 1080 × 720 | ![普通窗漏字](mixed-paste/before-1080.jpg) | ![普通窗替换选区](mixed-paste/after-1080.jpg) |
| 840 × 560 | ![窄窗漏字](mixed-paste/before-840.jpg) | ![窄窗替换选区](mixed-paste/after-840.jpg) |

## 官方基准和桌面取舍

复用 12 月 13 日输入报告第 3 页的 [21 组网页选区](mixed-paste/samples.json)。把源片段中的占位符换成[同一张双帧 APNG](../../tests/fixtures/red-blue.apng) 的 data URI。固定全选片段的操作，文件列表均为空。两端正式聊天输入框均缺少可比较的结果，桌面目标沿用 someblue 在 Issue 确认的规则。

| 客户端 | 观察与证据 | 正式聊天中一次粘贴的结果 |
| --- | --- | --- |
| [微博官方 WebIM](https://api.weibo.com/chat/) | 匿名获取当天入口、[app.8173ba51.js](https://h5.sinaimg.cn/m/pcweibochat/js/app.8173ba51.js)、供应商脚本及样式，离线加载仅见「用微博手机版扫描登录聊天」，编辑框 0 个。其他资源和请求被拦截，页面有初始化报错 | 未知 |
| 同版官方脚本的独立 textarea | 另挂载 pastableTextarea，逐组粘贴。210 ms 内 19 组有 pasteText，2 组无事件，未见 pasteImage。行内样本得到「本周读第三章红蓝交替方块」。JSON 中 webim 字段仅描述此组件 | 组件缺少正式会话和业务监听器，不能推断是否会加图 |
| 微博 Android | dev 的 Orca emulator list 返回空，没有隔离设备或可用 adb。[16.11.2 的历史记录](2026-12-09-animated-media.md)只覆盖普通动图操作。本次客户端版本未知 | 未知 |
| 桌面目标 | 已识别的单图与独立可见、可和纯文本核对的文字各保留一次。只有图片属性、包图链接或文件加不明文字时只加图。原图优先级不变 | 下列隔离验证覆盖编辑器和回环请求 |

## 浏览器真实复制与粘贴

Chrome Headless Shell 151.0.7922.34 使用[进程内剪贴板](https://chromium.googlesource.com/chromium/src/+/refs/tags/151.0.7922.34/headless/lib/browser/headless_browser_main_parts.cc#27)。来源页默认复制，向同进程目标页定向粘贴。21 组前后事件均为可信事件，纯文本与历史样本一致。两版的附件逐项相同，正文变化 10 组。

- 10 组独立正文原先全丢，修复后保留段落、行内说明、富文本、图注、可见网址、文件名、与 alt 同名的正文、两行重复文字、字面量标签和预格式空白。段落末尾两个 LF 保留。图注前由图片描述带出的分隔换行随描述去掉。
- 6 组单图或包图链接仍只有一张图，原选区不变。4 组纯文字走原入口。1 组普通外链图片没有可用文件，维持浏览器纯文本（含 alt），不下载图片。JSON 的 before 和 after 记录浏览器 innerText，块元素的空行可能额外显示一个 LF。
- 行内样本混贴与先图再文字得到同一草稿。一次撤销恢复「旧」和选区，重做后接着输入得到「前本周读第三章续后」。主动贴两次得到两份说明和两张图。
- 在本机拦截 [postMessage](../../src/client/im/transport.ts) 的请求，检查续写、分贴、重复操作、预格式、段落、图注、重复行和字面量共八次模拟提交。每次先发一份正文，再按操作次数发图。每张图均为原始 478 字节，SHA-256 为 `2a22c8cffd573ca5adf1a376a88c97ded197f2150c7653b480cc5d3f6b373fda`。未接入上游。

## 编辑与异步回归

[粘贴入口](../../src/components/im/ComposerEditor.tsx)原先选中图片分支后就跳过文字。[解析器](../../src/client/im/image-actions.ts)现在只在脱离页面的模板中核对图片两侧的文字，忽略脚本、属性及常见隐藏内容。独立文字按纯文本原样插入，换行统一为 LF。编辑器仅使用本地构造并转义的内容。无法核对的格式保守地不加图注，无法从剪贴板还原源页面的全部 CSS。

[草稿](../../src/components/im/MessageComposer.tsx)在粘贴时同步更新文字。慢原图占据原会话的附件位置，完成后只更新该附件。读取失败显示错误，保留说明和续写。中途切换到私聊再返回、删除文字后再贴两次、PNG 预览与内嵌原图共存均通过。文件加不明文字、隐藏文字、仅属性、文本不符、多图和普通附件均未改写选区或增加文字撤销步骤。

- 生产构建、TypeScript、改动文件 ESLint、发布说明生成通过。Chromium 33 项通过，含[混贴](../../tests/e2e/mixed-paste.spec.ts)、[选区](../../tests/e2e/composer-paste.spec.ts)、[附件顺序](../../tests/e2e/attachment-order.spec.ts)、[#42 预览](../../tests/e2e/attachment-preview.spec.ts)和[动图](../../tests/e2e/animated-image.spec.ts)。首轮 30 项通过，APNG 用例在模拟接口收到上一份文件后立即粘贴，最后等待发送按钮超时。改为等附件清空且编辑器可写后再粘贴，整组复跑通过。
- 两档 WKWebView 均用不可激活的隐藏窗口、非持久存储、生产静态资源、虚构会话和合成 paste。预置草稿上撤销恢复原文及选区，重做后续写正确。若先用脚本 insertText 创建草稿再粘贴，离屏环境会把两次脚本编辑一并撤销，普通文本插入也能复现。未确认系统快捷键的撤销分组。
- 未操作系统剪贴板、前台焦点、日常实例或 Test B。未验 Finder、办公软件、完整 Tauri 包、Windows、官方登录会话或真实收发。

## 独立复验与补充样本

首轮独立验收在构建 `Kfkb2-3YlAZH-gXmirYg6` 上通过 31 项和两档 WKWebView，另发现相邻 section 和表格单元格会漏字。用上述 Headless Shell 实际复制两段文字或两个单元格再加一张图，均复现。模板没有页面布局，核对前需要补出元素边界。修复后重新构建并复跑 21 组及这两组。段落间的 LF 和单元格间的制表符均保留，图片位置的 cover 被移除，附件均只有一份。两组已加入自动回归。

开发停止后，同一官方订阅的独立验收线程（gpt-6.2-sol，high）复验最终构建。Chromium 33 项全部通过，WKWebView 两档均通过正文、单图、撤销、选区、重做和续写检查。窄窗另用合成粘贴确认相邻区块与表格样本均保留所给纯文本中的分隔符和一张 APNG。开发线程按本次派发使用 gpt-6.3-astra（high）。两线程均按响应记录核实单一官方账号候选，无回退。
