# 改造任务与验收责任

> 本文是 2026-09-05 的历史任务记录。当前角色、调度、分支与验收提交规则以 [协作与交付流程](../development-workflow.md) 和根目录 `AGENTS.md` 为准；下列历史执行者与启动命令不作为新任务的默认配置。

日期 2026-09-05；协调与最终验收 Astro；基线 `8520bd1`。

| 工作包 | 执行者 | 文件边界 | 交付/验收 |
| --- | --- | --- | --- |
| A 决策、契约、风险 | Astro | docs/adr、验收规范、此计划 | 先定义身份/已读/错误不变量，区分本次实现与后续桌面发布 |
| B 协议与服务端 | Gemini backend | src/server、src/app/api | 去样本回退、共享归一化、明确业务错误、安全会话/图片；证据报告 |
| C 客户端状态与视图接线 | Gemini client | src/client、src/domain、page、im 组件、weibo-service | 取消+请求代际、按会话隔离、自动已读确认、无 production mock；证据报告 |
| D 自动化 | Gemini tests | tests、测试配置、package/lock | 独立合成 fixture 和异步时序/协议测试；运行结果、失败截图/trace |
| E 集成复核 | Astro | 最小必要修正、README、最终报告 | 独立检查 diff、重跑所有检查、核实声明，报告未覆盖门槛 |

最终集成中，Astro 接管并替换了客户端副作用控制器，保留 Gemini 的 transport/领域/展示工作并加固契约校验；补充了 17 个协议/控制器测试和 5 个强时序浏览器用例。详情与最终证据见 `acceptance-report.md`，不以初稿测试名称代替实际执行覆盖。

所有 Gemini 以 `codex exec --profile gemini --model gemini-3.8-flash-high -c model_reasoning_effort="high"` 启动，provider 必须 cpa。不许自行提交/推送、操作 Multica、启动其他 agent、发送消息或批量已读。并行只写不相交文件；协调者在其退出后改同文件。

## 冻结的接口合同

既有 URL 兼容：contacts；messages?id&isGroup&maxMid&count；poll?activeId&isGroup&sinceTime；POST read {id,isGroup}。

- 成功 contacts：`{source:"live", accountId:string, contacts:WeiboContact[]}`。
- 成功 messages：`{source:"live", accountId:string, conversationKey:"group:<id>"|"dm:<id>", messages:WeiboMessage[], hasMore:boolean, nextCursor:string|null}`。
- 成功 poll：`{ok:true, accountId:string, conversationKey, newMessages:WeiboMessage[]}`。返回最新重叠窗口，客户端按 ID 去重；sinceTime 不能排除同秒消息。
- 成功 read：`{ok:true, accountId:string, conversationKey}`；只在明确业务确认后成功。
- 失败：非 2xx，`{ok:false,error:{code:string,message:string}}`；无任何 message 样本。无 session 401、参数错误 400、上游/协议错误 502、超时 504。
- accountId 可为服务端会话不可逆指纹（不暴露 cookie）；server 若无已验证自己 UID 不硬编码 isSelf。客户端验证账号/会话响应，不匹配则失败且清旧账号可见数据。
- 测试可用 `accountId:"test-account"`，纯合成 ID `101/202/303`；会话名只用于复现说明。生产不留模拟按钮。
- 可读测试锚点：`conversation-<group|dm>-<id>`、`message-pane`（data-conversation-key）、`message-<id>`、`messages-loading`、`messages-error`、`read-error`、`load-history`、`mark-read`。
