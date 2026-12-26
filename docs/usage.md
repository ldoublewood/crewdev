# 使用说明

还没有安装？先看[安装部署](install.md)。

## 怎样写好需求

需求写得清楚，结果就更可靠。尽量说明三件事：

1. **要改什么**：哪个功能、什么行为。
2. **边界情况怎么办**：空值、超出范围、出错时。
3. **什么不能变**：已有的行为、接口、依赖。

| 不够清楚 | 更好 |
|---|---|
| 优化分页 | 修复 `paginate`：最后一页不满时数据会丢。页码超出范围时返回空列表，不要报错 |
| 加个缓存 | 给 `LRUCache` 增加过期时间，默认永不过期，不能影响已有的用法 |

一次只做一件事。大需求拆成几个任务，前一个合并后再做下一个。

## 网页版

### 新建任务

![新建任务](images/new-task.png)

- **仓库**：从 GitHub 上的默认分支开始。你本机没有推送的改动，它看不到。
- **模型**：写成“厂商/型号”，例如 `deepseek/deepseek-v4-flash`。支持 deepseek、openai、anthropic、google 四家，其中只有 DeepSeek 实际测试过。
- **费用上限**：到了会停下来问你。小任务可以先填 0.1。
- **加入架构师**：动手前先确认方案，费用约两倍。

### 处理确认

出现**黄色面板**就是轮到你了，处理之后任务才会继续。

| 面板 | 怎么处理 |
|---|---|
| 产品经理提问 | 回答，或者留空由它决定 |
| 确认需求和验收标准 | **最值得认真看的一步**：之后的实现和验证都以它为准。不对就点“提修改意见” |
| 确认方案 | 只在加入架构师时出现 |
| 请求执行命令 | 看清楚命令再同意。安装依赖通常需要同意；不放心就点“不同意”，并说明原因 |
| 用量达到上限 | 提高上限继续，或停止并按现有进度出报告 |
| 任务停下来了 | 模型、沙箱或 GitHub 出了问题。处理好后点“继续任务” |

### 看报告和推送

1. 先看结论，再看有没有醒目的警告。
2. 点开每条验收标准，看证据里的命令和输出，判断它是否真的能说明这条标准。
3. 点“查看代码改动”，看完再决定。
4. 点“推送并创建合并请求”。是否合并，在 GitHub 上由你决定。

结论不是“建议合并”时也可以推送，但请先弄清楚原因。

### 取消任务

点标题下面的“取消任务”。沙箱会销毁，没有提交的改动会丢失，已有的记录会保留。

## 从命令行使用网页版

网页版启动后，在你的仓库目录里：

```bash
crewdev login http://127.0.0.1:8787     # 登录，按提示在网页上同意
crewdev run "需求描述" --cloud           # 创建任务并跟踪进度
crewdev watch <任务ID>                   # 重新查看进度
crewdev approve <任务ID>                 # 处理待确认事项
crewdev cancel <任务ID>                  # 取消任务
crewdev logout                           # 退出登录
```

- 默认使用当前仓库的 `origin`，用 `--repo 所有者/仓库名` 指定别的仓库。
- 用 `--model 厂商/型号` 指定模型，默认用本机配置里工程师的模型。
- `Ctrl+C` 只是离开，任务会继续。取消要用 `cancel`。
- 直接编辑需求文档只能在命令行里做，网页上用“提修改意见”代替。

## 本机命令行

不需要网页版和 GitHub，直接在本机的 Git 仓库里工作：

```bash
crewdev init                  # 在当前仓库创建配置
crewdev run "需求描述"         # 开始任务
crewdev run --full "需求描述"  # 用完整团队
crewdev status                # 查看任务列表和进度
crewdev resume <任务ID>        # 继续中断的任务
crewdev report <任务ID>        # 查看验收报告
crewdev clean <任务ID>         # 清理任务的工作目录
crewdev clean --cache         # 清理依赖下载缓存
```

完成后，改动在 `crewdev/<任务ID>` 分支上，由你自己合并或删除。

### 配置模型

`init` 之后默认是不花钱的模拟模型，只写一个示例文件，用来熟悉流程。要用真实模型，修改仓库里的 `.crewdev/config.json`：

```json
{
  "language": "zh",
  "roles": {
    "productManager": { "model": "deepseek/deepseek-v4-flash" },
    "architect": { "model": "deepseek/deepseek-v4-flash" },
    "engineer": { "model": "deepseek/deepseek-v4-flash" },
    "tester": { "model": "deepseek/deepseek-v4-flash" }
  },
  "budget": { "maxCost": 0.5, "maxTokens": 2000000 },
  "pricing": {
    "currency": "USD",
    "models": { "deepseek/deepseek-v4-flash": { "input": 0.3, "cachedInput": 0.006, "output": 1.2 } }
  }
}
```

密钥从环境变量读取，不要写进配置文件。DeepSeek 是 `DEEPSEEK_API_KEY`。

| 配置项 | 说明 |
|---|---|
| `language` | `zh` 或 `en` |
| `roles` | 每个角色可以用不同的模型。测试员和工程师用不同厂商，更不容易犯同样的错误 |
| `budget` | 每个任务的费用和 token 上限，`null` 表示不限 |
| `pricing.models` | 每百万 token 的价格，以厂商官网为准。没有价格时费用显示“未知”，费用上限不生效 |
| `commands.allow` | 不用确认的命令前缀，例如 `["npm ci"]`。不能解除禁止 |
| `commands.timeoutSeconds` | 命令时限，默认 300 秒；联网命令至少 15 分钟 |
| `commands.isolation` | `auto`（默认）或 `off` |
| `commands.readOnlyPaths` | 隔离环境里额外可读的绝对路径 |
| `commands.env` | 允许传给命令的环境变量名，像密钥的名字会被拒绝 |

### 其他说明

- 按 `Ctrl+C` 会保存进度后停下，用 `resume` 继续。崩溃、断网、余额不足之后也一样。
- 每个任务使用全新的目录，需要依赖的项目通常要先安装一次，会请你确认。同一仓库之后的任务共用下载缓存。
- 没有完成的改动不会直接丢掉，会备份到 `refs/crewdev/backup/` 下。
- Python 项目要用虚拟环境时，Debian 和 Ubuntu 需要先安装 `python3-venv`。
- 任务数据在 `~/.crewdev/`，可以用环境变量 `CREWDEV_HOME` 换位置。
