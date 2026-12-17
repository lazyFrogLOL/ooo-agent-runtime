# OOO Agent Runtime

OOO 在 DeepSeek Harness 上实现了按依赖调度的 Agent 运行时。等待慢工具时，模型可以先处理其他已就绪分支，提前派发后续查询。当前提供对话和只读代码审查两个入口，处于实验阶段。

## 在本地运行

需要 Bash、Git、patch、tar、带开发头文件的 Node 24、pnpm 11.7 和原生编译工具链。测试还使用 Python 3.8 以上版本。在 macOS arm64 上验证过。首次安装会在 `.ooo/host` 构建固定版本的 Harness，约占 1.1 GB，无需修改现有宿主。

```bash
./ooo setup
./ooo demo
./ooo review --mock ooo_runtime/core.py tests/test_runtime.py
./ooo check
```

`demo` 演示静态图、动态追加查询、重启后追问。带 `--mock` 的代码审查会实际读取指定文件，使用脚本化回答验证流程，不评价代码质量。`check` 重建插件，运行 Python、Vitest、打包和 CLI 回归测试。三条命令均无需 API 密钥。

### 使用自己的模型

以下命令将用户输入或指定代码交给宿主配置的模型，可能产生费用。默认模型配置来自固定版本的 Harness，可用 `DEEPSEEK_API_KEY` 提供密钥。只传入允许发送的文件，先排除密钥和敏感数据。

```bash
./ooo review --json --focus "检查取消后是否仍有任务运行" ooo_runtime/core.py tests/test_runtime.py
./ooo run --session-id "$SESSION_ID" "针对刚才的问题，给出最小回归用例"
./ooo run --json "解释当前项目的测试入口"
```

`review` 强制使用只读模式。每个文件对应一个读取节点和一个分析节点，最后汇总，N 个不同文件会产生 N+1 个逻辑推理请求。仅接受当前目录下显式指定的 UTF-8 文本文件，每个文件至多 50 KiB、2,000 行、每行 2,000 字符。文件内容会进入汇总请求，应按模型上下文大小控制文件数量。临时图和 trace 在退出时清理，宿主保存会话。使用 `--json` 可取得会话 ID，将其赋给 `SESSION_ID` 后可追问。

`run` 使用普通对话循环，默认只读，沿用显式设置的 `DSH_PERMISSION_MODE`。已完成的 DAG 可在同一工作目录用 `run --session-id` 追问。中断的 DAG 尚不能逐节点恢复。业务操作 ID 只在单图内查重，外部写入不具备事务保证。

调度收益与任务结构有关。历史 L4 对照中总耗时缩短约 27.5%，L3 中则增加约 28%。两侧规划和请求有差异，详见[技术报告](docs/OOO-Agent-Runtime-技术报告.md)。[插件说明](dsh-plugin/packages/ooo-loop/README.zh.md)列出工具授权、预算和会话行为。

## 仓库结构

```
├── ooo                                    # 本地 CLI 入口
├── ooo_runtime/  examples/  benchmarks/   # Python v0.1 原型（三分钟看懂想法）
├── docs/                                  # 设计总览（单一权威入口）+ 设计文档
                                           # + 技术报告 + 评审/竞品文档 + 甘特图
└── dsh-plugin/                            # dsh 插件包快照（ooo-loop + ooo-mock-lab）
                                           # 及宿主集成 patch、复现步骤
```

**读这份就够了**：[docs/OOO-Agent-Runtime-设计总览.md](docs/OOO-Agent-Runtime-设计总览.md)——
问题、核心设计、两条实现线、实验结论、外部定位、已知缺陷、路线图，一份文档串完。

两条实现线：Python 原型验证想法（三模式对照 59s/45s/36s）；
dsh 插件线把它做成真实框架里的可替换 agent loop（fork agent-loop + profile patch
切换），并用"mock 实验室 + 真实模型（Kimi K2）"完成了四层实验验证。

---

# 以下为 Python v0.1 原型文档

## 调研定位（2026-09 现状）

| 层级 | 能力 | 代表工作 | 成熟度 |
|---|---|---|---|
| L0 | Sequential ReAct | 经典 ReAct loop | 基线 |
| L1 | Parallel Tool Calling（同批并发 + join） | OpenAI Agents SDK、LangGraph superstep | 成熟 |
| L2 | 非阻塞 Agent（工具 pending 时继续工作） | Google ADK non-blocking tool、AutoGen Core | 产品化中 |
| L3 | 动态 DAG + 乱序调度 + 推测执行 | LLMCompiler (ICML'24, 3.7×)、PASTE (2026, -48.5%)、Speculative Actions (ICLR'26)、AOSPEC (2026) | 论文/原型 |

**缺口**：尚无被广泛采用的通用运行时，把动态依赖发现、有状态乱序执行、
副作用隔离、验证提交、取消与 durable recovery 统一起来。本仓库是这个方向的
可运行最小骨架：先覆盖「动态 DAG + 事件驱动乱序调度 + 提交屏障」，
推测执行与 durable recovery 留作 roadmap。

## CPU 类比映射

| CPU | 本 runtime |
|---|---|
| instruction | `Task` |
| register dependency | `depends_on` |
| reservation station / ready queue | `TaskGraph.ready()` 扫描 |
| cache miss | 慢 `TOOL` 任务 |
| 单核流水线 | `REASON` 任务共享的 agent core（按计划优先级一次派发一个） |
| 动态依赖发现 | `Task.spawn`：任务完成后向图中注入新任务 |
| reorder buffer / retirement | commit barrier：`IRREVERSIBLE` 任务只在依赖全部 DONE 后提交副作用 |

关键原则（来自调研）：**可以乱序执行，但必须按安全约束提交。**

## 快速开始

```bash
# 场景 DAG 概览
python examples/investment_report.py

# 三模式对照 benchmark（约 8 秒，虚拟时间 5% 速率回放）
python benchmarks/compare.py

# 渲染时间线对比图（需要 daimon managed python）
python benchmarks/gantt.py
```

## Benchmark 结果（投研报告场景）

场景：拉取财报(12s)/新闻(2s)/行业(8s)/竞品(4s) → 各自分析 → 综合报告(5s) → 发送邮件（不可逆）。
其中「拉取现金流明细(10s) + 现金流分析(2s)」在**运行时才被财务分析动态发现**。

| 模式 | makespan | 加速比 | agent 利用率 | 工具冻结 |
|---|---|---|---|---|
| Sequential (ReAct) | 59s | 1.00× | 37% | 37s |
| Parallel-Join (L1) | 45s | 1.31× | 49% | 23s |
| **Out-of-Order (L3)** | **36s** | **1.64×** | **61%** | 0s |

![gantt](benchmarks/gantt.png)

Out-of-Order 相对 Parallel-Join 的两个增益来源，图上都清晰可见：

1. **流式消费**：新闻(2s)一回来，新闻分析立刻开始，不等最慢的财报(12s)；
   join 屏障下所有分析都要等到 12s。
2. **动态发现即调度**：财务分析 18s 完成时 spawn 的「拉取现金流明细」立刻派发；
   wave 语义下它要等下一轮 replan（27s 才启动）。

## 代码结构

```
ooo-runtime/
├── ooo                                    # 本地 CLI 入口
├── ooo_runtime/
│   └── core.py            # Task / TaskGraph / Runtime（三种调度模式）/ commit barrier
├── examples/
│   └── investment_report.py   # 投研报告场景（含 spawn 动态发现、不可逆副作用）
└── benchmarks/
    ├── compare.py         # 三模式对照 + 指标输出
    ├── gantt.py           # 时间线渲染
    ├── results.json       # 执行轨迹
    └── gantt.png
```

## v0.1 已实现 / 未实现

已实现：

- [x] 动态任务图 + READY 扫描调度
- [x] REASON/TOOL 双类资源模型（agent core 单线程，工具后台并发）
- [x] 运行时动态依赖发现（`spawn`）
- [x] `effect_class` 元数据 + 不可逆操作的依赖就绪门禁（不保证全局按序提交）
- [x] 三模式对照 benchmark：makespan / 利用率 / 工具冻结时间 / 执行轨迹

Roadmap（对应调研中的缺口）：

- [ ] 推测执行：对高可预测后继任务提前派发，验证后 commit / mispredict 后丢弃
- [ ] read_set / write_set 冲突检测（并发副作用安全）
- [ ] 取消与 pipeline flush（取消传播、部分结果作废）
- [ ] 真实 LLM 接入：planner 从自然语言生成 DAG，替代手写场景
- [ ] cost-aware 调度：推测预算 vs 关键路径收益的权衡
- [ ] durable recovery：事件日志 + 状态快照，崩溃后从断点恢复（Temporal 思路）

## 指标定义

- **makespan**：首个任务开始到最后一个任务完成的 wall-clock（虚拟秒）
- **agent 利用率** = REASON 任务总时长 / makespan（agent core 没闲着的时间占比）
- **工具冻结**：顺序/join 模式下 agent 因等工具而无法推理的时间

调研判断：目标不应是「agent 永不空闲」（那会把 I/O 等待换成 token 成本与幻觉风险），
而是**关键路径缩短 / 增加的推理与推测成本**。v0.1 先测前半项。
