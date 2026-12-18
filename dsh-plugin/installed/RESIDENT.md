# 在 DeepSeek Harness 会话中使用 OOO

本地试用包 `dsh-ooo@0.0.1-alpha.16` 面向 macOS arm64 桌面版附带的 Harness `0.3.0-rc.3` 和 `0.3.0-rc.4`。插件随选定的配置加载，进程退出后，下一次启动同一配置仍会加载。普通消息沿用原生循环，默认开启只读预取，包括符合规则的外部查询。需要明确指定依赖链及答案来源时，也可发送一条完整的 `/ooo` 指令。

## 安装与移除

已有可信的本地 tgz 可以直接安装。自行构建需要仓库根目录的 `./ooo setup` 提供依赖和 Node 24。构建命令最后一个参数应为尚不存在的目录。

```bash
node dsh-plugin/installed/pack-resident.mjs "$PWD/.ooo/resident-16"
bundle="$PWD/.ooo/resident-16/dsh-ooo-0.0.1-alpha.16.tgz"
```

建议使用一个全新的配置名。下面第一条 Harness 命令会用内置模板重新初始化指定配置，已有同名配置时请换一个名字。日常启动只执行最后一行。Web 会话沿用宿主的模型和认证配置。

```bash
dsh="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
"$dsh" --profile ooo-trial --from-default-profile web --dump-config >/dev/null
"$dsh" plugin --profile ooo-trial add "$bundle" --offline --ignore-scripts
"$dsh" --profile ooo-trial
```

接入 SDK 用 `sdk` 模板，按原方式经标准输入和输出使用 JSON-RPC。移除后重启选定配置。

```bash
"$dsh" plugin --profile ooo-trial remove dsh-ooo
```

只在受信任的工作区安装可信包。以上流程在隔离的 Web 与 SDK 配置中验证过安装、配置解析和移除。命令注册、实际工具及多轮执行通过本机 SDK 验证。桌面图形界面的渲染与交互需另行验证。

## 普通中文任务

```text
请在 dsh-plugin/installed/job.mjs 中搜索 startJob，说明停止和清理是怎么做的。

请在线核对 npm 官方注册表里 ajv@8.20.0 和 ipaddr.js@2.5.0 的发布信息，给出两个包的文件数。

先看 dsh-plugin/packages/ooo-loop/package.json 中的生产依赖。请在线核对 npm 公共注册表里 ajv 和 ipaddr.js 的固定版本，给出发布包的文件数。
```

第一条可能提前做一次单文件 `grep`。第二条在首轮模型请求期间即可查询公开版本。第三条先由模型发起原生 `read`，等完整的清单回执进入会话，插件从生产依赖中取出用户点名的精确版本，在下一次推理期间查询。模型可以自行选择其他工具。预取结果不会主动加进提示词，也不会取代模型作答。详见[同文对照、异常与适用范围](../../docs/OOO-透明预取实测.md)。

## 控制预取

安装插件会启用预取。隐私敏感的工作区建议先关闭联网。把以下内容保存为 `local-only.yml`，启动时加上 `--patch "$PWD/local-only.yml"`。把 `networkPrefetch` 换成 `prefetch` 可以关闭全部透明预取。`/ooo` 和模型正常发起的工具调用仍受各自的权限规则控制。这两个开关都不能代替网络隔离。

```yaml
- id: ooo-resident
  name: dsh-ooo
  config:
    networkPrefetch: false
```

```bash
"$dsh" --profile ooo-trial --patch "$PWD/local-only.yml"
```

- [候选规则](predict.mjs)只分析当前轮直接用户消息。允许的外部目标为固定版本的公开非作用域 npm 地址及包含 40 位提交号的 GitHub 原文地址。动态 npm 只取完整 `package.json` 的 `dependencies` 里用户点名的三段数字版本。避免在指令中放入私有包名或秘密。规则会跳过一些否定、条件和引用表达，无法完整理解自然语言意图。
- [调度与验证](prefetch.mjs)在模型开始生成和输出完整工具块时检查候选。每轮上限四项、同时最多两项，8 秒触发取消，启动 30 秒后不再复用。后台任务由当前会话持有。原生工具必须可见、允许并发，推测调用遇到审批请求即放弃。正式调用仍独立通过宿主权限检查。相同结果最多消费一次，未命中时走原生工具。等待在途预取也可能变慢。
- 只预取 `web_fetch` 和受限的 `grep`。本地搜索限制常见源码或文档、简单符号和不超过 512,000 字节的单个真实文件。搜索前后与使用前核验文件身份、长度及变更时间。可能修改文件的调用会使本轮本地预测失效。不推测 `read`，避免提前改变宿主的文件已读状态。不会猜测或提前执行 Bash、写入和任务控制操作。
- 提前访问远端仍会留下网络请求，取消无法撤回已发出的请求。固定版本和固定提交减少漂移，无法保证远端永不变更。插件只在当前轮内短暂保存通过检查的结构化值。其他宿主扩展可以订阅 `ooo/prefetch` 事件查看候选、命中、取消和丢弃。事件记录关联 ID、工具名和阶段等信息，不含用户原文、路径、URL 或结果正文。宿主自身的日志和会话记录另计。

## 显式 /ooo 查询

假设目录中有几份按包名命名的 npm 发布记录。第一条指令先读上游和独立包，检查上游的唯一生产依赖，只打开那份依赖记录。第二条指令要求模型根据字段含义定位路径。后续普通提问仍可以看见前面已经交付的答案。

```text
/ooo 读取 strip-ansi.json。按 dependencies 只查 ansi-regex.json、color-convert.json。另查 has-flag.json。只返回 JSON dep=末项#/name，version=末项#/version，flag=另查1#/version。

/ooo 读取 strip-ansi.json。另查 has-flag.json。只返回 JSON main=起点的包名，flag=另查1的版本号。
```

| 指令片段 | 执行方式 |
| --- | --- |
| `读取 a.json` | 主链起点。用句号、分号或换行分隔各段 |
| `另查 b.json` | 独立输入，按出现顺序记作另查1、另查2、另查3 |
| `按 dependencies 选择 a.json、b.json` | 字符串值或单键对象的键必须精确匹配一个候选。可用 `key=来源` 绑定 ASCII 别名 |
| `按 最小值对应的键 选择 ak.json、nc.json` | 要求所有候选与计数字段完全对应，最小值唯一 |
| `按 pairs 达到 50000 选择 3km.json，否则 7km.json` | 仅接受安全整数，包含等号。最多连续选择三层，每次只读取命中项 |
| `只返回 JSON k=末项#/name` | 起点、第1层、第2层、第3层、末项、另查1 等指定来源。`#` 后是 JSON Pointer，数组从 0 开始 |
| `只返回 JSON k=末项的包名` | 一次模型调用定位字段。程序校验路径和冲突，从该来源的回执读取实际值 |

输入支持明确的工作区相对路径、`glob *.json`、`grep license package.json`、固定版本的公开非作用域 npm URL 和由 40 位提交号固定的 GitHub 原文 URL。路径、文件名和搜索模式只支持受限的 ASCII 形式。glob 的匹配范围沿用宿主，可能包括子目录。JSON 文件直接取字段，普通文本提供 `/lines` 数组与 `/count`。glob 提供 `/paths` 与 `/count`，grep 提供 `/matches` 与 `/count`。例如 `另查1#/matches/0/lineNumber` 读取第一处行号。输出限 16 个字段，只允许短字符串、布尔值、安全整数与 null。

## 显式查询的执行与保护

- [会话接入](resident.mjs)注册命令，并处理 SDK 作为普通用户消息投递的同名指令。只接收当前会话、当前轮次的单条直接输入。以信号、会话、消息 ID 和原文联合核对。每轮仅消费一次。子代理与内部推理不会重复触发。
- [原生读取](resident-tools.mjs)只调用本轮可见、宿主标明可并发的工具，经 `ctx.tools.execute` 走宿主审批及 guard。独立输入由会话所有者名下的 [Jobs](job.mjs) 执行。主链一项就绪即继续。出错、取消、超时或插件卸载时通知兄弟任务停止，等待回收。60 秒是取消信号触发点，清理还需等待宿主响应。
- [字段提取](resident-plan.mjs)在任何读取之前检查指令和候选。工具输出不能追加文件、URL 或命令。缺失、歧义、截断、重复 JSON 键、不匹配的回执和冲突的字段映射会停止交付。模型可从实际路径中选错另一个合法字段。需要确定性时请明确指定路径。
- 没有额外的预规划请求。全路径模式不生成模型回答。自然语言字段模式传递宿主系统提示、本次字段问题和相关来源的路径清单，不附加原始标量值、完整历史或文件正文。键名、问题和系统提示也可能包含敏感信息。查询与结果进入宿主会话，后续原生模型调用可能读取这些内容。在线查询会联系相应站点，模型请求可能计费。
- 显式入口仅处理以 `/ooo` 开头的请求。复杂语义选路、任意代码执行、大文件、写入操作和跨轮隐式引用不在此入口的范围内。每次只读取当前指令列出的来源。独立查询即使在主链失败时也可能已经发出。

[查看真实对照和失败记录](../../docs/OOO-常驻插件实测.md)

## 本机回归

```bash
./ooo check
OOO_TEST_INSTALLED=1 OOO_STRESS_TURNS=100 node --test dsh-plugin/installed/resident*.test.mjs
```

第二条命令独立创建临时配置，使用本机 SDK 和真实文件，省略模型密钥。它检查了独立命令入口、同一进程内的多次查询、切换会话、输入变化、工具拒绝、取消与下一轮恢复。透明路径额外用脚本代替模型流，验证真实 grep 的跨轮更新、正式请求被拒绝、预取被拒后回退和只提交一次结果。`OOO_STRESS_TURNS` 控制改写并搜索同一文件的轮数，可填 3 到 150，默认 3。
