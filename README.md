# OOO Agent Runtime

OOO 在 DeepSeek Harness 上实现了按依赖调度的 Agent 运行时。等待慢工具时，模型可以先处理其他已就绪分支，提前派发后续查询。可以用自然语言生成并执行只读任务图，也可以使用普通对话或固定的代码审查流程。目前处于实验阶段。

## 在本地运行

需要 Bash、Git、patch、tar、带开发头文件的 Node 24、pnpm 11.7 和原生编译工具链。测试还使用 Python 3.8 以上版本。在 macOS arm64 上验证过。首次安装会在 `.ooo/host` 构建固定版本的 Harness，约占 1.1 GB，无需修改现有宿主。

```bash
./ooo setup
./ooo demo
./ooo review --mock ooo_runtime/core.py tests/test_runtime.py
./ooo check
```

`demo` 演示静态图、动态追加查询、重启后追问。带 `--mock` 的代码审查会实际读取指定文件，使用脚本化回答验证流程，不评价代码质量。`check` 重建插件，运行 Python、Vitest、打包和 CLI 回归测试。这些离线检查均无需 API 密钥。

### 常驻会话插件

macOS 上的 DeepSeek Harness 0.3.0-rc.3 和 0.3.0-rc.4 可以加载 [常驻插件](dsh-plugin/installed/RESIDENT.md)。安装后，直接输入普通中文即可试用透明预取。模型继续使用原生循环，插件可以在模型生成工具调用时提前做少量只读查询。只有模型实际发起相同调用且宿主允许时，结果才会进入会话。

```text
请在线核对 npm 官方注册表里 ajv@8.20.0 和 ipaddr.js@2.5.0 的发布信息，给出两个包的文件数。
```

**默认会提前联网**，限符合规则的固定版本 npm 元数据和固定提交的 GitHub 原文。请求有可能未被模型使用。可[关闭联网或整个预取](dsh-plugin/installed/RESIDENT.md#控制预取)。[只读同文实测](docs/OOO-透明预取实测.md)分别记录前台工具等待和总耗时。

**提前运行测试默认关闭。** 可信隔离工作区可[登记固定命令与输入摘要](dsh-plugin/installed/RESIDENT.md#让已批准的测试先跑)。用户明确要求运行一次时，原生 Bash 测试可以和模型推理、依赖核查重叠。同轮重复请求可复用核验过的成功结果。测试会执行真实代码，需审查命令、依赖和副作用。详见[长任务同文实测](docs/OOO-长任务同文实测.md)。

可以把命令登记为“项目回归”，允许模型用原生 Jobs 接手已启动的测试。固定版本的依赖查询在上游回执提交后启动，工作区变动会使相关候选失效。历史新增的搜索默认只观察。详见[同文对照与后台调用实测](docs/OOO-原生后台对照.md)。

也可明确使用 `/ooo` 查询单条依赖链和最多三个独立输入。下例直接按回执路径取值，无需模型生成答案。此入口的[上一版对照](docs/OOO-常驻插件实测.md)使用了不同提示词。

```text
/ooo 读取 package.json。另查 glob *.json。只返回 JSON name=起点#/name，files=另查1#/count。
```

### 使用已安装的 DeepSeek Harness

在 macOS 桌面版 `0.3.0-rc.2` 或 `0.3.0-rc.3` 附带的 CLI 上试用。每次创建隔离的 headless 配置，默认由本地规则选择原生 Agent Loop 或 OOO。仅在需要时离线安装来源适配器或规划器，退出时清理会话和原始轨迹。不会在桌面聊天窗口添加按钮。

```bash
./ooo harness auto --mock --file README.md --file LICENSE "按需补查"
./ooo harness plan --mock --file README.md "列出验收步骤"
OOO_TEST_INSTALLED=1 node --test dsh-plugin/plan.test.mjs
```

默认用 `./ooo setup` 已备好的构建依赖打包。指定 `OOO_HARNESS_TGZ` 指向受信任的本地插件包可跳过构建，`OOO_DSH_BIN` 可指定宿主 CLI 路径。去掉 `--mock` 会使用环境变量 `DEEPSEEK_API_KEY`，可能产生费用。参数和用量口径沿用下方 `plan`、`auto`。详见[本机试用说明](dsh-plugin/installed/README.md)。

真实运行的 `--engine auto` 将普通问答、开放式写作优先交给原生循环。结构化提取、外部工具、显式验收与条件任务使用 OOO。在 `--json` 输出的 `engineDecision` 中查看原因。可用 `--engine ooo` 强制进入 OOO，或在没有强制策略时用 `--engine native`。原生路线也会限制模型预算与工具权限。固定开发宿主和默认模拟运行沿用 OOO。

```bash
./ooo harness plan --mock --engine auto "写一段发布说明"
./ooo harness plan --mock --engine auto --file dsh-plugin/examples/order.json \
  "根据所给文件输出 JSON 对象。对应关系 amount=F1#/amount。"
```

### 轻量乱序执行

已安装宿主可显式使用 `--engine lite`。这条路线支持一条动态查询链和独立后台任务，跳过模型预规划。默认路由保持不变。以下示例离线运行真实本地测试，最终回答为模拟文本。仅对已审查的测试启用 `--allow-tests`。

```bash
./ooo harness auto --engine lite --mock --json --max-requests 1 \
  --sources dsh-plugin/examples/lite.json --allow-tests \
  "读取 release。根据 report 名称只查对应的订单金额。另查 checks，报告回归结果。"
```

查看 `task_graph` 的 `background`、`discoveries` 和 `timings`。F4 在后台跑调度器回归，F1 返回版本对应的报告名后即可读取 F2，F3 不会执行。这条路径不保证语义选择正确。详见[适用范围与限制](dsh-plugin/PLANNING.md#轻量乱序执行)。

### 让慢工具和后续查询重叠

把允许查询的文件和工具列在清单里，直接描述任务。下面的预览使用真实模型推导依赖，会产生 API 费用，但不会读取输入正文。换成 `auto` 会访问 GitHub 和 Microsoft Learn。

```bash
./ooo harness plan --json --file dsh-plugin/examples/manifest.json \
  --sources dsh-plugin/examples/cascade.json \
  "按包清单中的 bugs 链接找到对应仓库，查主语言和默认分支，再按仓库的许可证查对应的 key 和 node_id。另查传统 Consumption 计划函数超时上限。"
```

希望离线预览时，可以把两层依赖写明。第一层从 F3、F4 中选一个，依据其实际结果再从 F5、F6 中选一个。F2 的独立查询可以一直运行。

```bash
./ooo harness plan --mock --json --file dsh-plugin/examples/manifest.json \
  --sources dsh-plugin/examples/cascade.json --discover F1=F3,F4=F5,F6 \
  "查对应仓库和许可证资料，核对函数超时上限。"
```

默认 `--dispatch auto` 会参考本地耗时、模型决策时间和工具并发限制选择调度方式。用 `--dispatch ready` 强制尽早派发，`--dispatch batch` 等同层完成。查看 `estimate.dispatch`、`discoveries` 和 `finalNodes` 核对估算与运行结果。自动识别适用于从清单中逐层择一的任务，识别不准时可显式指定。能唯一映射到证据字段和候选名称的简单中文整数比较可在本地执行，省去对应的模型调用。详见[规则与边界](dsh-plugin/PLANNING.md#动态派发后续工具)。

### 成本调度和交付验收

`--sources` 支持公开网页、GitHub 仓库与 Issue、只读远程 MCP 和明确授权的本地 Node 测试。外部访问和测试运行均须提供清单。测试必须额外传 `--allow-tests`，只运行可信代码。旧版开发工作区需重新运行一次 `./ooo setup`。详见[配置、样例和限制](dsh-plugin/PLANNING.md)。

```bash
./ooo harness plan --mock --strategy adaptive --sources dsh-plugin/examples/sources.json "结合全部来源分析技术选型"
./ooo harness auto --contract dsh-plugin/examples/answer.json --max-requests 2 "上午入库 19 件，下午入库 24 件。用 JSON 的 total 和 unit 给出总数和单位。"
```

第一条仅预览。第二条使用真实模型，会产生费用。可用 `--schema` 校验 JSON 结构，或用 `--contract` 核对字段值、数字、逐字引文、命令和篇幅。失败时最多追加一次无工具的修改，重新检查全部约束，仍未通过则不交付。

不提供验收文件时，插件从任务中提取可检查的要求。用下面的离线预览查看 `inferred.schema`，再将 `plan --mock` 换为 `auto` 执行真实任务。自动提取不额外调用模型。对数值正确性等业务要求，仍建议提供独立的验收文件。

```bash
./ooo harness plan --mock --strategy adaptive --json "上午入库 19 件，下午入库 24 件。输出 JSON 对象，字段为 total（整数）、unit（字符串），禁止额外字段。"
```

真实运行默认按当前目录、宿主和模型积累工具与推理延迟，保存在 `.ooo/latency-v1-*.json`。同类计时至少 3 个样本才参与估算。用 `--no-calibration` 关闭读写，或用 `--costs` 固定参数。用 `--no-inference` 关闭新增的自动验收规则。

### 从自然语言生成任务图

`plan` 只生成并校验计划，`auto` 在同一次运行里生成计划、执行并回答。执行时可能产生 API 费用。`--mock` 可离线运行固定 DAG，配合 `--strategy adaptive` 可以离线检查策略选择。

```bash
./ooo plan "把整理一次读书会拆成准备、现场和复盘任务"

./ooo auto --model deepseek-v4-flash \
  --file ooo_runtime/core.py --file tests/test_runtime.py \
  --max-nodes 10 --max-requests 7 --max-output-tokens 8192 \
  --max-tokens 32768 --timeout-ms 120000 --graph audit.json \
  "先检查并发取消逻辑。若存在提交竞态，再查测试是否覆盖，并说明证据。"
```

- `--file` 可重复提供。规划请求只附带任务和文件名，读取工具只能访问清单中的项目文件。执行时选中的文本可能进入模型请求。请先排除机密，控制输入长度。文件与来源合计最多 32 项，每个文件不超过 50 KiB，正文受宿主读取窗口限制。
- `--strategy adaptive` 是真实运行默认值。对少量且明确要求全部使用的输入，按工具等待、模型推理、额外请求及合并开销估算提前分析是否划算。可用 `--costs` 固定参数。部分明确条件由本地判断，未识别的条件、范围不明或分阶段任务可由模型生成 DAG。所有授权输入均应允许发送。
- `--strategy direct` 在没有条件规则时读完全部授权输入并汇总，预览不调用模型。`--strategy dag` 强制模型规划。明确的交付契约在两种模式都生效。
- `--max-repairs 1` 默认允许计划和答案各修复一次，共用总预算。无效 JSON、依赖缺失、字段错位或环可请求重新规划。越权工具、未批准的输入和权限字段直接拒绝。设为 0 同时关闭两类修复和中间推理截断或空白回答的单次重试。
- `--branch` 可指定互斥文件或阈值，`--contract` 支持字段间的算术关系。默认对可识别的材料做本地重算。用 `facts` 从原始输入独立提取答案字段。用 `--semantic independent` 让同一模型另开无草稿的取证请求，再校验引文并复核答案。模型复核会产生额外用量，失败时不交付。详见[条件分支与语义验收](dsh-plugin/PLANNING.md#条件分支与语义验收)。
- `--max-nodes` 默认 16，计入读取、推理、新增核查与续跑。`--max-requests` 默认是节点上限加一，覆盖初次规划、修复及全部执行调用。默认最多追加 4 项核查，每条链允许续跑两层。

| 预算参数 | 默认值 | 约束 |
| --- | ---: | --- |
| `--max-output-tokens` | 8192 | 整个任务的输出额度。每次请求设置生成上限，按已用额度和待执行节点重新分配，预留交付与必需复核额度。 |
| `--max-tokens` | 32768 | 根据服务端已上报的输入、缓存和输出累计判断。单次新输入可能使总量越线，此时停止并报错。 |
| `--timeout-ms` | 120000 | 首轮规划与执行共享截止时间。到期请求取消。CLI 另外设置 5 秒进程退出余量。 |

输出截断、超额或取消时不会发布半成品。服务端未返回用量时不启动下一次模型调用。计量口径和中止行为取决于模型服务，以上限制无法保证固定的人民币费用。DeepSeek 官方适配器未指定推理档位时，规划和普通资料整理默认关闭额外推理，数值推算和模型规划的 DAG 执行使用低档。其他模型保留宿主默认设置。

- `--graph` 只写新文件，记录初始图、最终依赖、追加关系、耗时和已上报用量，不保存原始工具返回。计划文本、节点名称和路径可能包含任务信息。`--json` 输出逐行事件，`task_graph` 中可取得相同信息，包含 `estimate`、`timings`、`validation`、`strategy`、`routeReason`、`planningRequests`、`limits`、`attempts` 和 `usage`。`lengthCheck` 在可识别字数要求时给出测量值，末段按最后一个非空行计算。成功以 `final` 结束。规划或执行失败时，CLI 在能取得记录的情况下输出 `task_error` 并以非零状态退出。
- 分开运行 `plan` 和 `auto` 会重新规划。预览文件用于检查，不会自动加载执行。当前仅在新会话首轮规划，后续 `run --session-id` 沿用对话循环。生成图不能执行 shell、改文件或自行授予其他工具权限。
- 命中本地条件规则时，运行时先读选择文件，只把命中的材料接入答案依赖。运行时检查引用、循环、工具和预算，无法保证计划的业务逻辑正确。详见[规划器契约](dsh-plugin/packages/ooo-loop/README.zh.md)。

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
- [ ] Python 原型仍使用手写场景。自然语言规划已在 DSH 的 `plan` 和 `auto` 中实现。
- [ ] cost-aware 调度：推测预算 vs 关键路径收益的权衡
- [ ] durable recovery：事件日志 + 状态快照，崩溃后从断点恢复（Temporal 思路）

## 指标定义

- **makespan**：首个任务开始到最后一个任务完成的 wall-clock（虚拟秒）
- **agent 利用率** = REASON 任务总时长 / makespan（agent core 没闲着的时间占比）
- **工具冻结**：顺序/join 模式下 agent 因等工具而无法推理的时间

调研判断：目标不应是「agent 永不空闲」（那会把 I/O 等待换成 token 成本与幻觉风险），
而是**关键路径缩短 / 增加的推理与推测成本**。v0.1 先测前半项。
