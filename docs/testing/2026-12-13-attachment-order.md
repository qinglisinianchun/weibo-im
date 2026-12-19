# 连续添加附件时保留用户顺序

[Issue #34](https://github.com/someblue/weibo-im/issues/34) · 2026-12-13 · macOS 15.7 离屏 WKWebView。原输入报告第 2 页使用 0.3.0 的静态前端（db74ebd），本次独立重建主线 [4d7c190](https://github.com/someblue/weibo-im/commit/4d7c190b721cfcba5de53bc46fab480c742957d0) 和本分支前端，构建标识分别为 `dNXs7zzfVz6nmf3fe0quJ` 和 `K49XsbH9UiQ8SvxBfroWp`。

## 从草稿到请求

先粘贴带微博文件 ID 的图片 A，附一张 PNG 预览。本机延迟 1250 ms 返回红蓝色块原图。再贴鲸鱼 PNG B 或拖入文本文件 C，等全部就绪后点一次发送。下表的顺序同时核对了草稿和本机按接收时间记录的 multipart 请求。间隔取两次输入事件的实测时间差。

| 第二个动作 | 修复前 | 修复后 |
| --- | --- | --- |
| 1080 × 720 贴 B | 112 ms，B → A | 118 ms，A → B |
| 840 × 560 贴 B | 106 ms，B → A | 105 ms，A → B |
| 拖入 C | 122 ms，C → A | 111 ms，A → C |
| 等原图就绪后贴 B | 1573 ms，A → B | 1565 ms，A → B |

| 窗口 | 修复前 | 修复后 |
| --- | --- | --- |
| 普通 | ![普通窗先显示鲸鱼](attachment-order/before-normal.jpg) | ![普通窗先显示原图](attachment-order/after-normal.jpg) |
| 窄窗 | ![窄窗先显示鲸鱼](attachment-order/before-narrow.jpg) | ![窄窗先显示原图](attachment-order/after-narrow.jpg) |

[窄窗加载中](attachment-order/loading.jpg)可见第一项仍在读取，第二项已有缩略图，发送按钮禁用。每项均可单独移除。

| 文件 | kind / MIME | 字节 | 请求文件 SHA-256，与对应源文件一致 |
| --- | --- | ---: | --- |
| A · image.apng | image / image/apng | 478 | `2a22c8cffd573ca5adf1a376a88c97ded197f2150c7653b480cc5d3f6b373fda` |
| B · 第二张.png | image / image/png | 967 | `c2b0024ecb466fee90604b761b50ac2da3b9d1423944727593b8d330a0d08ff4` |
| C · 第二份.txt | file / text/plain | 11 | `803f1702f77fa78cf32076f2e3f30495755faea9b6656e84df9ab12a861bbce4` |

## 原因与修复

[粘贴入口](../../src/components/im/ComposerEditor.tsx)从单图 HTML 识别原图引用。原先[输入组件](https://github.com/someblue/weibo-im/blob/4d7c190b721cfcba5de53bc46fab480c742957d0/src/components/im/MessageComposer.tsx#L81-L141)只把读取计数加一，等原图返回后才把附件追加到末尾。本地文件立即追加，界面和提交循环又共用这个数组，因而耗时改变了两者的顺序。

[修复后的输入组件](../../src/components/im/MessageComposer.tsx)在粘贴时就向当前会话的草稿追加具有唯一 ID 的读取项。成功只替换对应项，失败移除该项并提示，主动移除时中止对应请求。后续回调不能新建已移除的项。提交前检查整份附件列表，全部就绪后才允许用户主动提交，逐项确认后移除。

## 复测范围

基线 4 组、修复后 13 组，分别记录 8 和 34 次本机模拟提交。核对虚构会话、请求类型、文件名、大小及字节摘要。除上表外，修复版还检查了以下场景。

- 去掉 PNG 预览也保序。三张原图按第三、第二、第一的次序返回，中间穿插本地 PNG、末尾拖入文件，最终五项按添加顺序提交。加载中合成 Enter 和直接触发表单均无请求，就绪后等手动点击。
- 移除读取项、移除后重加本地项、取消最后一项读取后立刻发送剩余文件，迟到结果均未恢复已删项。读取失败保留其他项，重新粘贴按新位置加入。
- 读取时切换会话，另一会话可单独发送。回到原会话保留原顺序。三个同名文件移除中间一份，仅第一、第三份的摘要出现在请求中。
- 正文和 A 已确认，下一文件模拟返回 503。切走再返回，只余失败项和末项，重试没有重发正文和 A。
- [自动回归](../../tests/e2e/attachment-order.spec.ts)在无界面 Chromium 中控制响应顺序，核对实际 multipart 字节和重试。两项在基线均失败，修复后与已有原图识别用例一起连续三轮通过。

## 官方端与未测边界

[12 月 9 日官方端记录](2026-12-09-animated-media.md#L45-L46)中，官方网页 WebIM（app.15b59f04.js）复制群图可同时给出 PNG 和含文件 ID 的 HTML，官方 Android 16.11.2（8272）大图菜单只观察到保存入口。两端在相同延迟下连续添加附件的行为均未知。按本次授权，以用户添加顺序作为桌面目标。

本次仅使用虚构数据、临时网页存储和本机应答，窗口不可激活且从未显示。粘贴、拖放、点击和按键均为页面事件。未操作安装版、系统剪贴板、真实账号、上游或 Windows。未验收真实系统粘贴、Finder 拖放、实际收件顺序或 0.4.1 集成包。未改变图文混贴、坏图预览或动图传输策略。
