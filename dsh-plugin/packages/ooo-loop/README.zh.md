---
description: "DeepSeek Harness 的实验性依赖就绪 DAG 驱动器。"
kind: "package-reference"
---

# @deepseek-ai/dsh-ooo-loop

[English](README.md) | 中文

这是从 DeepSeek Harness `0d1f50007f` 派生的实验性 `agentLoop` 提供方。应当**替换**而不是同时挂载 `dsh-agent-loop`。同时省略 `dag` 和 `planner` 时使用普通对话循环。两项不能同时启用。

## 自然语言规划

CLI 入口见[根目录说明](../../../README.md)。插件也可以在宿主配置中启用。以下示例只在用户首轮生成计划，执行器仅接受明确授权的项目内只读输入。

```yaml
- name: '@deepseek-ai/dsh-ooo-loop'
  config:
    agents: []
    planner:
      mode: execute
      tracePath: ./example-trace.json
      files: [north.txt, south.txt]
      strategy: adaptive
      maxRepairs: 1
      maxOutputTokens: 8192
      maxTokens: 32768
      timeoutMs: 120000
      maxNodes: 10
      maxRequests: 7
      maxSpawnDepth: 2
      maxSpawnedCalls: 4
```

`strategy: adaptive` 先在本地判断输入范围与任务结构。短文本和明确要求使用全部材料的小任务可直接作答。集成方应通过只读元数据传入 `inputBytes`。文件大小未知、超过 4 个文件或合计超过 16 KiB 时改用 DAG。没有条件规则时可指定 `direct` 读完全部授权材料，或指定 `dag` 强制生成任务图。路由只是一项启发式优化，不能作为访问控制。

`branch` 规则优先于直答。启用推断后，部分自然语言条件也会生成规则。执行时先读选择文件，在答案依赖中核对命中分支。SDK 默认 `semantic: local`，真实 CLI 默认 `auto`，可用 `model` 强制无工具复核。复核、编辑和至多一次生成重试共享预算。模型调用上限与用量见 `attempts`，本地计算关系可放入 `contract.relations`。见[完整示例](../../PLANNING.md#条件分支与语义验收)。

使用 `mode: preview` 时不调用读取工具。直接作答的预览不调用模型。DAG 预览需要模型生成计划，允许一次预算内修复。上例中的文件由宿主绑定到 `F1` 和 `F2`，模型只看到任务和输入清单。工作区及文件访问策略由宿主管理。CLI 校验真实路径，并在读取前复核。插件集成时需为每次运行设置独立的私有 `tracePath`，完整 trace 包含原始结果。CLI 默认清理临时 trace。

模型只生成推理节点，列出 `id`、`name`、`prompt`、`dependsOn` 和全局 `outputNode`。唯一的输出节点必须能接收所有分支结果。运行时为被引用的输入各生成一个 `read` 或 `ooo_source` 节点。额外工具、自由路径、权限字段、重复 ID、环、未知依赖及脱离输出的任务都会使计划在派发前失败。执行失败不会降级到普通对话去重试。

`deferredInputs` 可标记条件输入，不得成为初始依赖。当前执行节点可通过 `ooo_expand` 请求核查，参数仅有 `name`、`prompt` 和已授权的 `inputs` ID。运行时先验证整批请求，按需新增读取和核查节点，再将下游依赖改接到续跑节点。同一文件只读取一次。核查节点本身不能继续委派。无需补查时不会启动对应工作。条件是否满足由模型判定，文件授权应按全部可能读取的内容设置。

`maxRequests` 计入实际的规划、修复、静态推理、动态核查与续跑。结构错误最多重写一次。`maxRepairs: 0` 禁用修复。未知权限、工具或未批准文件直接拒绝。每次扩展都要保留剩余分支的请求额度。若显式条件核查在原计划中没有足够空间，会将已验证的推理指令合并为一步，保留初始文件依赖，为核查和续跑预留位置。仍无法容纳时，在读取前报错。`planning` 与执行时间分开记录。CLI 生成图模式关闭宿主的模型重试，并省略 DeepSeek 额外会话日志和插件清单。

规划、修复和执行共用 `maxOutputTokens` 输出额度、`maxTokens` 已报告总量和 `timeoutMs` 运行时限。规划和修复每次最多 2048 个输出 token。总量含缓存输入，按服务端回报核算，可能因最后一次请求超出。截止时间通过 AbortSignal 传递，宿主工具必须配合退出。失败时可另外指定私有 `failureTracePath` 保存用量与策略，不保存工具正文。详见[CLI 预算说明](../../../README.md)。

执行时对明确指定的中文整篇字数、末段字数做有限检查，每个英文、数字和标点均计为一字符，排除空白、星号和反引号。末段按最后一个非空行近似计算。如果超限且有可用预算，可增加一个无工具的编辑节点。它复用草稿和必要的已读证据，不重复读取材料。不能保证所有自然语言约束均可识别或精简后一定达标，`lengthCheck` 记录实际初稿与精简结果。仅推断出篇幅要求时，强制 `direct` 禁止追加。显式契约适用于所有路由。

新选项 `costs`、`contract`、`sources` 详见[成本调度、交付校验与慢工具](../../PLANNING.md)。小任务可在本地生成含 `early` 节点的两步图。外部工具参数由宿主绑定，模型仅能引用授权编号。

## 配置 DAG 模式

配置 `dag` 后，第 1 轮执行声明的任务图。触发输入会被领取并记录一次；它只是触发配置任务，**不是**自然语言 planner 的输入。已被移除的触发输入不会启动图。执行期间排队的 followup/steering 会在后续普通轮次消费，不会修改正在执行的 DAG 分支。

```yaml
- name: '@deepseek-ai/dsh-ooo-loop'
  config:
    maxParallelToolCalls: 4
    dag:
      tracePath: /tmp/ooo-trace.json
      outputNode: analyze
      nodes:
        - id: fetch
          name: fetch evidence
          kind: tool
          tool: registered_read_tool
          effect: pure
          arguments: {}
        - id: analyze
          name: analyze evidence
          kind: reason
          prompt: Summarize the evidence.
          useInput: true
          spawnTools: [registered_read_tool]
          dependsOn: [fetch]
    agents: []
```

`outputNode` 必须指向末端 REASON。它发出工具调用时，最终回答来自最后一次续跑。整张图成功、trace 写入完成后，宿主只记录这条最终回答，追问能看到它。省略该字段保留早期仅写 trace 的行为。`useInput: true` 使本分支及其续跑获得触发消息。每次 REASON 经 `agent/request` 和 `prepareCall` 解析模型、推理设置与 `maxTokens`。

### 工具与预算

- 新配置在根工具上显式声明 `effect: pure`，在允许补查的 REASON 上声明 `spawnTools`。候选工具须为本分支已成功的静态祖先，且当前发起 Agent 可见。请求返回和实际派发前会复核。将 `spawnTools` 设为 `[]` 禁止补查。
- 任何有前置依赖、声明了 `operationId`、标记为 `idempotent` 或 `irreversible` 的工具，其名称在全图禁止派生。显式操作 ID 在同一张图内唯一，映射为稳定的 `ooo:op:<id>` 调用 ID。跨进程去重和写入回滚需外部支持。
- 为兼容早期实验，整张图都没有 `outputNode`、`effect`、`operationId` 和 `spawnTools` 时，默认根工具是可重复查询。旧配置接入有副作用的工具前必须补齐声明。运行时无法自行判断一个工具是否真的只读。
- 解析模型参数时只接受 JSON 对象。默认每个分支最多续跑 8 层，全图最多增加 64 次工具调用。可用 `maxSpawnDepth` 和 `maxSpawnedCalls` 调整。超限、重复调用 ID、无效参数和违规调用导致整批拒绝。
- 重复节点或业务操作 ID、环、未知依赖、非法输出节点在派发前失败。工具调用和结果按调用 ID、参数、节点 ID 配对。续跑保留原任务与分支证据。

## 调度与失败语义

- 同时只运行一个 REASON；其余就绪 REASON 保持 pending，不预先放进已启动的 Promise 链。
- 工具使用宿主当前的 `executionMode` 分类，以及每次 DAG 启动时读取的 `maxParallelToolCalls`。独占工具等待其他工具完成，并持有工具槽直到 finalize 结束。等待中的独占工具阻止后续就绪工具越过屏障。REASON 仍可与工具重叠。
- 独立 API `runOutOfOrder(graph, executors, options)` 接受 `signal`、正整数 `maxParallelTools`（默认 10）和同步 `toolMode` 回调。直接调用者须为非并行安全工具提供分类。`effect: 'irreversible'` 也要求独占工具槽，但这**不是**事务提交协议。
- 失败或取消后不再派发新任务，等待已经实际启动的任务结束后拒绝。未开始节点保持 pending。排空是协作式且没有强制时限：永不结束的工具仍可阻塞退出。已经发生的外部写入不会回滚。
- 结构化工具错误会使节点失败并阻止依赖它的工作；本版不支持错误恢复边。
- REASON 必须以 `stop` 或 `tool-calls` 结束。缺少 finish、取消、`max-tokens` 截断、提供方错误及未知 finish 都不会被当成分析成功。
- 派生工具后会创建 continuation，并将原有 pending 下游改接到 continuation；REASON 上下文包含已完成的祖先锥结果。

## 测试

将本包复制到固定版本、已安装依赖的临时 Harness checkout 的 `packages/experimental/ooo-loop`；参见[集成说明](../../README.md)。从宿主根目录执行：

```sh
pnpm exec vitest run --config packages/experimental/ooo-loop/vitest.config.ts
node ./node_modules/typescript/bin/tsc -b packages/experimental/ooo-loop
```

包级配置包含全部 `.spec.ts`、排除真实提供方 `.e2e.ts`，并将宿主 testkit 间接导入的 loop/invariant 统一到本 fork。保留测试导入 `@deepseek-ai/dsh-ooo-loop`；包级配置将自引用和宿主 testkit 导入统一解析到当前 checkout，不再静默选择原 loop。验证本 fork 时不要以宿主全局测试命令替代这个配置。

- `scheduler.spec.ts`：失败/取消、实际执行槽、有界工具并发、独占准入、spawn 与死锁。
- `dag.spec.ts`：模拟外部服务的执行边界测试，覆盖参数/工具校验、结束状态、错误传播及 continuation 顺序。
- `dag-inbox.spec.ts`：真实 Cordis 服务、Agent 驱动器/工厂、inbox 和已注册工具准入；模型响应使用确定性 fixture。
- 其余 spec 保留对继承的串行循环的覆盖。

`review.spec.ts` 和 `hardening.spec.ts` 覆盖派生权限、续跑上下文、失败和取消、会话输出与调度扫描次数。构建宿主后运行 `node packages/experimental/ooo-loop/scripts/headless.mjs` 可检查模拟模型下的真实 CLI 加载和跨进程追问。真实缓存测试需单独启用。

## 已知限制

完成后的会话可以追问。节点级请求历史、崩溃恢复、全图 token 硬上限和超时强制排空仍未实现。DAG 未复用完整的系统提示组装及 `agent/pre-step`，暂不支持依赖 `additionalContexts`、`concludesTurn` 或非文本结果的工具。

每个 REASON 都会增加一次请求和上下文开销。标准会话 usage 对应最终回答。成功后写出的 trace 含文本结果和按节点记录的 `usageByNode`，提供方未返回用量时不填该项。不同请求的前缀缓存命中情况可能不同。trace 可能包含敏感内容，父目录须预先存在，每次运行应选择独立的私有路径。
