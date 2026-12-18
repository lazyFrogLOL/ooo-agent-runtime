# 在 DeepSeek Harness 会话中使用 /ooo

本地试用包 `dsh-ooo@0.0.1-alpha.14` 面向 macOS arm64 桌面版附带的 Harness `0.3.0-rc.3`。插件随选定的配置加载，进程退出后，下一次启动同一配置仍会加载。普通消息沿用原生循环。仅在需要按依赖查询只读材料时，发送一条完整的 `/ooo` 指令。

## 安装与移除

已有可信的本地 tgz 可以直接安装。自行构建需要仓库根目录的 `./ooo setup` 提供依赖和 Node 24。构建命令最后一个参数应为尚不存在的目录。

```bash
node dsh-plugin/installed/pack-resident.mjs "$PWD/.ooo/resident-14"
bundle="$PWD/.ooo/resident-14/dsh-ooo-0.0.1-alpha.14.tgz"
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

## 从一个实际例子开始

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

## 执行与保护

- [会话接入](resident.mjs)注册命令，并处理 SDK 作为普通用户消息投递的同名指令。只接收当前会话、当前轮次的单条直接输入。以信号、会话、消息 ID 和原文联合核对。每轮仅消费一次。子代理与内部推理不会重复触发。
- [原生读取](resident-tools.mjs)只调用本轮可见、宿主标明可并发的工具，经 `ctx.tools.execute` 走宿主审批及 guard。独立输入由会话所有者名下的 [Jobs](job.mjs) 执行。主链一项就绪即继续。出错、取消、超时或插件卸载时通知兄弟任务停止，等待回收。60 秒是取消信号触发点，清理还需等待宿主响应。
- [字段提取](resident-plan.mjs)在任何读取之前检查指令和候选。工具输出不能追加文件、URL 或命令。缺失、歧义、截断、重复 JSON 键、不匹配的回执和冲突的字段映射会停止交付。模型可从实际路径中选错另一个合法字段。需要确定性时请明确指定路径。
- 没有额外的预规划请求。全路径模式不生成模型回答。自然语言字段模式传递宿主系统提示、本次字段问题和相关来源的路径清单，不附加原始标量值、完整历史或文件正文。键名、问题和系统提示也可能包含敏感信息。查询与结果进入宿主会话，后续原生模型调用可能读取这些内容。在线查询会联系相应站点，模型请求可能计费。
- 插件不会自动改写普通任务。复杂语义选路、任意代码执行、大文件、写入操作和跨轮隐式引用不在此入口的范围内。每次只读取当前指令列出的来源。独立查询即使在主链失败时也可能已经发出。

[查看真实对照和失败记录](../../docs/OOO-常驻插件实测.md)

## 本机回归

```bash
./ooo check
OOO_TEST_INSTALLED=1 node --test dsh-plugin/installed/resident*.test.mjs
```

第二条命令独立创建临时配置，使用本机 SDK 和真实文件，省略模型密钥。它检查了独立命令入口、同一进程内的多次查询、切换会话、输入变化、工具拒绝、取消与下一轮恢复。
