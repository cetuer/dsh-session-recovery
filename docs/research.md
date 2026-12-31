# 检索记录与判断依据

检索日期：2026-12-28。下面区分公开报告直接观察到的事实、维护者/复现者的分析与对个案的推断。没有取得原始 SSE/WebSocket 捕获、请求体或具体代理配置，不能把任何单一原因确认为根因。

## 1. `ds 1214` 是什么

- DeepSeek 官方更新日志：2026-12-14 上线 **DeepSeek-V4.1-Flash-1214**；API 调用方式与价格不变，仍用 `deepseek-flash` 访问最新版。1214 是 V4.1 Flash 的一个 checkpoint。
  - https://api-docs.deepseek.com/updates/
- OpenCode Go 在 12 月中旬开始把 `deepseek-v4.1-flash` 路由到 1214；社区用 DS 1214 简称。
  - https://github.com/anomalyco/opencode/issues/71003
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7718597600

## 2. 现象一：显示 `Need read …` 一类内部规划，然后停住

最贴近的公开问题是 OpenCode **#54861**：OpenCode Go / `deepseek-v4.1-flash` 的回答被放进 `reasoning_content`，或 CoT 片段泄漏到可见 text。

- 原报告（较早的版本）记录两个方向：完整答案只在 reasoning、`content` 为空；或思维链片段出现在可见 text 开头。维护者用模拟模型确认客户端原样显示收到的块，真正分流位置要看原始 SSE。
  - https://github.com/anomalyco/opencode/issues/54861
- **1214 上仍出现**：2026-12-15 评论，同一模型 ID 已是 1214；一次计划请求跑了约 9 分 13 秒、98,127 个 reasoning tokens、仅 1 个 output token，只有 reasoning 块，完整计划藏在末尾；推理中有 `Go. Write. Final. Done.` 的失控重复。
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7718597600
- **绕过反代后的直接重放**：12 月 17 日评论，第三方 harness → LiteLLM → OpenCode Go OpenAI-compatible 路由。把失败请求转换成 Chat 格式后直接发 Go 端点，绕过 LiteLLM，同一请求流式 3 次一组。A 组出现正常、reasoning 混进可见内容、答案全藏在 reasoning；B 组正常两次、reasoning 混进可见内容一次。6 次中 3 次方向错误，HTTP 200；短提示对照 4/4 正常。报告者还观察到工具调用以原始 `<tool_use>` 类标记出现在 reasoning 中而未执行。
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7814421897
- 11 月 28 日评论记录：发生在字面 think 结束标签附近被切开后，模型常无法恢复，可见部分退化为填充语重复，直到输出上限或人工中止。针对较早版本/路由，但机制与之后 1214 的重复退化一致。
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7231469548

同源或相邻问题：

- **#49673**（9 月 18 日，V4.1 Flash 首发）：OpenCode Go 上答案仅在 reasoning；直接 DeepSeek API 上英文规划句 `No new messages… / Let me report concisely.` 拼到可见 text 前。说明不是 1214 才出现的新问题。
  - https://github.com/anomalyco/opencode/issues/49673
- **vLLM #48645**：自托管 `deepseek_v4` reasoning parser 在 `thinking=true` 时默认从 REASONING 状态开始，只在终止标记退出；模型若直接作答没发终止标记，整段答复被归到 `reasoning_content`，`content` 为空。这是 vLLM 的实现证据，不是 OpenCode Go 内部代码的直接证据，但解释“终止符缺失/状态机未退出就整段走错通道”。
  - https://github.com/vllm-project/vllm/issues/48645
- **magpie #11592**（12 月 26 日）：用户选 `DeepSeek-V4.1-Flash-1214[1m]`，网关误当 Claude 上下文后缀把 `[1m]` 剥掉，请求落到 32K 输出变体；`reasoning_effort=max` 吃满 32K 预算，`finish_reason=length`，零 text、零 tool calls。直连对照带后缀到 64K、无后缀 32K。不等于用户代理的 bug，但证明反代/网关的模型别名、输出变体与输出预算可以单独制造“只有推理过程然后没了”的尾部。
  - https://github.com/yetone/magpie/issues/11592
- **OpenCode #76218**（12 月 25 日，v2.6.7 + 1214）：有时报 `OpenAI Chat stream ended without finish_reason`，长回复/长工具调用更多见。维护者用 mock 复现：大请求被上游/代理拒绝，端点却以 HTTP 200 返回短 JSON 错误体而非 SSE，客户端把它当空流重试并丢失真正错误。这不是第一段文本的直接解释，但如果“停住”最终报该错，应抓响应头、状态码、错误体，不只是盯模型。
  - https://github.com/anomalyco/opencode/issues/76218

**判断**：第一段是纯内部规划独白（读什么、看哪些行、哪些可能无关），不是回答草稿。最可能是上游服务或协议桥把 reasoning 误放进可见 text/content；也可能是思考结束后未正确切到最终通道。客户端照收照显。若该轮结束却没有结构化工具调用，agent loop 没有动作可执行，看起来就是“说到一半停住”；若仍在长输出，可能继续在可见通道里耗尽推理和输出预算。

## 3. 现象二：`</conversation> </assistant> </user>` 循环

没有检索到精确字符串与 DS 1214 + OpenCode 反代同时对应的公开 issue；不把猜测写成已证实事实。可确认的相邻证据：

- #54861 多个报告：推理/文本边界被字面 think/answer 类标记误切后，输出同质化重复（`Go. Write. Final. Done.`、`Let's write…`、`I'll do it now. → Run. → Let's go.`），直到输出上限或手动中止。
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7231469548
  - https://github.com/anomalyco/opencode/issues/54861#issuecomment-7718597600
- #56352：长历史重放旧推理含错误格式的工具/模板标记时，模型可能模仿旧模式；中断工具留下未闭合配对还能稳定触发终止符或原始工具 JSON 作为普通文本输出，`finish=stop` 工具不执行。归因有争议：维护者 bot 说无法独立复现；官方文档要求带 tools 时回传 reasoning，所以只作“污染上下文会放大标记泄漏”的旁证，不下定论。
  - https://github.com/anomalyco/opencode/issues/56352
  - https://github.com/anomalyco/opencode/issues/56352#issuecomment-6456044405
- **#50206**：OpenCode Go 上 DeepSeek V4.1 Flash 等把工具调用输出成原始 XML/DSML 标记，被当普通文本。
  - https://github.com/anomalyco/opencode/issues/50206
- DeepSeek 官方 Thinking Mode：带 tools 时须正确回传 reasoning，不带 tools 无需且忽略；不同协议的 effort 字段、thinking 分隔与工具历史不是可随意互转的普通文本。
  - https://api-docs.deepseek.com/guides/thinking_mode/

**判断（推断）**：这些不是正常 Markdown/XML，而是角色或聊天模板边界标记出现在正文，更像模型失去“当前输出通道/角色”的稳定状态，陷入模板标记或重复 token 退化。具体由模型自身、反代改写、错误停止条件还是被前几轮污染历史触发，单凭文本不能定责。继续把循环原文喂回同一会话没有收益，应立即中止并换上下文。

## 4. 为什么恢复需要 Skill + 宿主钩子

普通 Skill 是按需加载的说明文本，不能监听 token、取消流或调用会话 API；即使模型在循环中途读到，它也可能正处在退化状态，无法可靠自救。因此：

- **插件**在宿主里观察流与回合，主动取消、建新会话、投递确定性摘要，并注册 Skill。
- **Skill**规范接手后的行为，避免把损坏文本当指令、重放副作用或无限恢复。

## 5. 处理优先级

1. 停掉坏流，不把循环原文贴回新会话。
2. 拿原始响应帧确认是 `delta.content` 还是 `delta.reasoning_content`，查 `finish_reason`、usage、响应 HTTP 状态和 Content-Type。
3. 核对代理模型别名、输出变体、上下文/最大输出预算是否被改写；协议转换（Anthropic/Responses ↔ Chat）若丢 reasoning 或把标记误切，优先改走原生官方端点。
4. 在恢复侧用独立上下文 + 可核对摘要继续，并把自动接力限制为有限次数；这是止损，不等于修复上游。
