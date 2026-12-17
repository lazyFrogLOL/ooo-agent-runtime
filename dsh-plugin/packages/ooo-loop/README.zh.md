---
description: "DeepSeek Harness 的实验性依赖就绪 DAG 驱动器。"
kind: "package-reference"
---

# @deepseek-ai/dsh-ooo-loop

[English](README.md) | 中文

这是从 DeepSeek Harness `0d1f50007f` 派生的实验性 `agentLoop` 提供方。应当**替换**而不是同时挂载 `dsh-agent-loop`。不配置 `dag` 时，运行继承的普通对话循环。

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
