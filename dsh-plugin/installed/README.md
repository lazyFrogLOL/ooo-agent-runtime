# 本机 Harness 试用

常驻会话见 [普通消息预取与 /ooo 显式查询](RESIDENT.md)。本页其余内容介绍一次性 headless 启动器。

当前验证范围为 macOS arm64 上 DeepSeek Harness 桌面版 0.3.0-rc.2、0.3.0-rc.3 随附的 CLI。需要 Node 24。该入口锁定宿主版本，找不到匹配的 CLI 会退出。可用 `OOO_DSH_BIN` 显式指定可执行文件。

在仓库根目录运行。默认用 `./ooo setup` 准备的 esbuild、Zod、Ajv 和 ipaddr.js 构建本地包，再通过宿主的 `dsh plugin add` 离线加载。已有本地包时可设置 `OOO_HARNESS_TGZ` 为绝对路径，无需构建旧宿主。插件在本机进程内运行，只使用自己信任的包。

```bash
./ooo harness auto --mock --file README.md --file LICENSE "按需核查两份材料"
./ooo harness plan --mock --file README.md "列出发布前的检查项目"
OOO_TEST_INSTALLED=1 node --test dsh-plugin/plan.test.mjs
```

`--mock` 会用预写回答验证调度，并按计划调用本机的文件读取工具。真实调用仅使用环境中的 `DEEPSEEK_API_KEY`，默认模型为 `deepseek-v4-flash`。不读取桌面端登录凭据。任务、文件名和选中的文本可能发送给模型并产生费用。示例使用最多 4 次请求。

```bash
./ooo harness auto --max-requests 4 --file README.md "根据文档列出三个离线验收步骤"
```

## 选择执行方式

- `--engine auto` 是已安装宿主真实运行的默认值。用 `./ooo harness plan --mock --engine auto "起草一封交接邮件"` 做不收费的路由预览。原生预览只给出选择和原因，不装插件、不读正文、不生成任务图。真实 OOO 规划预览可能调用模型。
- `--engine native` 保留宿主自身的模型调用和工具选择。加载 `native.mjs` 限制模型、请求数、输出、工具名及可读取路径，并记录请求回执。仅在有外部来源时为该路线安装相同的 `ooo_source` 工具，跳过 OOO 模型路由。原生模型可能不使用所有授权输入，也不执行 OOO 的答案修订、校准和本地验收。强制原生与显式契约、分支策略、固定成本参数、非自适应策略、强制模型复核等冲突时会报错。
- `--engine lite` 显式启用单链查询与原生 Jobs，跳过整图预规划。支持本地判断，遇到语义选择可能额外调用模型。0.3.0-rc.3 已验证，rc.2 本轮未验证。详见[离线示例和限制](../PLANNING.md#轻量乱序执行)。
- `--engine ooo` 后再由 `--strategy` 选择 OOO 内部策略。固定开发宿主和未指定引擎的 `--mock` 使用 OOO。原生路线没有脚本化的执行模拟。
- `--json` 和 `--graph` 都给出 `engineDecision`。原生路线给出 `attemptedInputs`、`blocked`、`timings`、`usage` 和 `attempts`。原生循环的每次模型轮次和每次工具调用都消耗节点额度。原生会发送宿主系统提示、工作目录等上下文，已有材料可能被重复计入后续请求。请仅在可发送这些信息的目录使用。

## 提前派发

具有材料选择关系的自然语言任务可由模型从已授权输入清单推导依赖。用 `--discover auto` 主动要求推导，或用 `--discover F1=F3,F4=F5,F6` 显式定义两层。默认 `--dispatch auto` 估算工具和决策时延，再选择尽早调度或等齐同层。显式选择原生循环时，仅手动声明的候选组应用层次守卫。详见[动态派发后续工具](../PLANNING.md#动态派发后续工具)。

## 实现范围

- `launch.mjs` 以独立的 HOME 和 DSH_HOME 创建临时 headless 配置。安装时不传密钥。单次任务禁用自动标题、额外会话日志、插件清单及自动重试，以便核对调用次数。设置只读权限且禁止交互式批准。
- `plugin.mjs` 注册 `ooo-planner` 模型路由。原生 Agent Loop 调用该路由，规划器通过宿主的模型适配器执行内部请求并回传最终回答。需要启动器提供本次任务的配置，单独安装压缩包不会接管日常对话。
- `pack.mjs` 在构建时把固定版工具接口换成 `tools.mjs`。每项输入使用一个原生 `ctx.tools.execute()` 批次。宿主文件读取串行，清单绑定的 `ooo_source` 支持并行。模型不能指定 Shell 命令和远程工具参数。可信测试需单独启用 `--allow-tests`。详见[成本调度、交付校验与慢工具](../PLANNING.md)。
- 使用 `--branch` 指定条件读取，`--semantic local` 仅在本地验收，`--semantic model` 另发无工具复核请求。修订和复核共享原预算。详见[示例与边界](../PLANNING.md#条件分支与语义验收)。
- 命令返回时清理临时配置、会话和原始轨迹。不能用此次会话 ID 恢复对话。`--graph 新文件.json` 可保留任务图。总用量看 `--json` 中 `task_graph.usage`，外层会话只看到最终一次生成。令牌上限依赖服务端回报，最后一次输入可能使总量超出预算。
- 完整 OOO 真实任务默认在当前目录的 `.ooo/latency-v1-*.json` 积累本地耗时。用 `--no-calibration` 或 `--costs` 停止读写。没有显式验收文件时会从任务和已读证据中提取可测要求，`--no-inference` 可关闭新增规则。详见[校准与验收](../PLANNING.md)。
- 临时配置、按需安装和冷启动都会影响耗时。比较速度时用同一计时口径，单独记录工具和模型重叠时间。
