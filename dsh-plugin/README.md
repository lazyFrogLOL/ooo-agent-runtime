# dsh 插件包（OOO loop + mock 实验室）

在已安装的 macOS Harness 0.3.0-rc.2 或 0.3.0-rc.3 上运行 `./ooo harness auto`，见[独立插件试用说明](installed/README.md)。下文的开发环境使用固定版 0.1.6-alpha.1。

这里是两个 dsh 实验包的**快照**，开发在 dsh clone 内进行、定期同步到这里：

- `packages/ooo-loop/` — OOO agent loop（fork 自 `@deepseek-ai/dsh-agent-loop` 0d1f50007f）。
  [成本估算、交付校验和慢工具](PLANNING.md)分别在 `src/cost.ts`、`src/answer-check.ts` 和 `src/sources.ts` 实现。`src/planner.ts` 选择直答、提前分析或生成任务图，`src/plan-budget.ts` 统一核算规划、修复和执行的用量，`src/graph-config.ts` 与手写图共用静态校验。
  `src/scheduler.ts`（事件驱动乱序调度器）、`src/dag.ts`（静态 DAG 驱动路径 +
  spawn 动态发现 + 依赖改道 + 祖先锥上下文注入）、`agent.ts`/`index.ts` 的挂钩。
  fork 的测试套件保留在 `tests/`，并增加 scheduler/DAG/inbox 回归测试。当前行为与限制见[包说明](packages/ooo-loop/README.zh.md)，本轮变更见[正确性加固](../docs/OOO-安全加固.md)。
- `packages/ooo-mock-lab/` — 确定性验证实验室：脚本化 mock LLM 适配器
  （顺序回放 / `match` 内容路由 / 每条响应独立 `thinkMs`）+ 定时工具
  （`mock_fetch` / 拟真 `fetch_data`，延迟来自 config）+ 8 个场景 patch。

## 复现步骤

在独立仓库根目录运行 `./ooo setup`。脚本从 GitHub 取出固定提交 `0d1f50007f9bca3f52b06e1c3074fa14d5fb0720`，以 Git archive 建立副本、应用集成补丁、按锁文件安装依赖、编译原生模块并构建宿主和插件。可设置 `DSH_SOURCE` 指向已有的本地 Harness Git 仓库，或用 `OOO_REGISTRY` 指定 npm 镜像。插件源码改动后运行 `./ooo build` 刷新副本。

```bash
./ooo check
./ooo demo
./ooo auto --mock --json --file ooo_runtime/core.py --file tests/test_runtime.py "分析并按需补查"
./ooo review --mock --json ooo_runtime/core.py tests/test_runtime.py
```

若要单独对照场景，进入 `.ooo/host` 后运行以下命令。示例 trace 相对于启动目录写入，同名文件会被覆盖。CLI 的 `demo` 使用临时路径。

```bash
pnpm dsh --profile headless --patch packages/experimental/ooo-mock-lab/bench.patch.yml "分析这家公司"
pnpm dsh --profile headless --patch packages/experimental/ooo-mock-lab/bench-ooo.patch.yml "分析这家公司"
```

## 验证本 fork

在固定版本、已安装依赖的临时宿主中运行（不需要 API key）：

```bash
pnpm exec vitest run --config packages/experimental/ooo-loop/vitest.config.ts --maxWorkers 2
node ./node_modules/typescript/bin/tsc --build packages/experimental/ooo-loop --pretty false
```

必须使用包级配置：宿主 testkit 会间接导入原 loop，该配置将其统一映射到本 fork。仅运行宿主默认测试不能证明 OOO 路径正确；`.e2e.ts` 真实提供方测试不在这个命令内。

另有一项使用真实 DeepSeek 接口的缓存测试，它只发送测试用的合成提示词。设置 `DEEPSEEK_API_KEY` 后，单独执行以下命令会产生 API 用量。未设置密钥时由原用例自行跳过。

```bash
# 在 .ooo/host 中
node node_modules/vitest/vitest.mjs run --config packages/experimental/ooo-loop/vitest.live.config.ts --maxWorkers 1
```

## 场景 patch 一览

| patch | 内容 |
|---|---|
| `bench.patch.yml` / `bench-ooo.patch.yml` | L2 确定性对决：4 抓取 + 4 分析 + 1 综合（mock 模型每次 0.5s） |
| `bench-spawn.patch.yml` | M2 spawn：分析财报动态发现竞争对手抓取 |
| `bench-l3.patch.yml` | 真实模型首跑（真实思考 + 确定性工具） |
| `bench-l3-baseline.patch.yml` / `bench-l3-slow.patch.yml` | L3 可折叠地形对决（财报 90s） |
| `bench-l4-baseline.patch.yml` / `bench-l4-ooo.patch.yml` | L4 发现式慢 follow-up 对决（舆情核查 90s） |

真实模型场景通过环境变量路由（Anthropic 兼容端点即可）：

```bash
DEEPSEEK_API_KEY=<your-key> DEEPSEEK_BASE_URL=<anthropic-compatible-endpoint> \
  pnpm dsh --profile headless --patch .../bench-l4-ooo.patch.yml "分析这家公司"
```
