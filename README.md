# crewdev（暂用名）

在终端里运行的多智能体软件团队。你用一句话描述需求，产品经理、架构师、工程师、测试员四个 agent 协作完成，最后交付一个 Git 分支和一份验收报告。

> 第一版功能已完成，仍属早期版本。在 5 个小任务的[对比评测](docs/evaluation.md)中，团队与单个 agent 正确率相同，费用约为 10 倍，首轮有 3/15 次误报；改进后重跑相关任务 9 次，没有再出现。真实模型目前只在小任务上试过；安装依赖的流程在几个开源小项目上演练过，但真实模型在大仓库和需要安装依赖的项目上的效果还没有验证。

## 验收报告怎么看

任务结束后生成 `report.md` 和 `report.json`，用 `report <任务ID>` 查看。结论由程序按规则计算，模型不参与：

| 结论 | 什么时候出现 |
|---|---|
| 不建议合并 | 有标准失败，或任务没有完成 |
| 需要人工检查 | 有标准未验证，或标准本身可能写错，或测试疑似被削弱，或测试员改过已有文件，或分支上有来源不明的提交，或没有任何改动 |
| 建议合并 | 以上都没有，并且程序在最终提交上把测试员引用的命令重新执行了一遍，全部成功 |

**报告不能保证的事**：程序能证明命令真的成功了，但不能证明这条命令足以说明这条标准。请对照第 2 节的命令判断。测试削弱检测按文本规则进行，会有漏报，例如只把期望值改松时发现不了。

## 安全提醒

本工具直接在你的电脑上运行，**不是真正的沙箱**。请只在你信任的仓库中使用。

- 任务在 `crewdev/<任务ID>` 分支和单独的目录里进行，不修改你的工作区和主分支，不合并、不推送。
- 安装依赖、联网、删除文件要你同意；提权和修改任务目录以外的内容会被禁止。
- Linux 上装有 bubblewrap 时自动开启系统隔离：默认断网，只能写任务目录。没有隔离时，按命令文字判断的规则可以被脚本绕过，运行时会警告。
- 你同意联网的命令（如 `npm install`）会运行第三方代码，它能联网，也能读到仓库的 `.git` 目录。

## 安装

需要 Node.js 22.13 以上和 Git。

```bash
corepack pnpm install && corepack pnpm build
```

想把 `node_modules` 集中放到 `out/` 下，请在安装前执行：

```bash
mkdir -p out/node_modules && ln -sfn out/node_modules node_modules
```

## 使用

在你的 Git 仓库里运行（把路径换成本项目的位置）：

```bash
node /path/to/crewdev/out/dist/cli/main.js init
node /path/to/crewdev/out/dist/cli/main.js run "需求描述"
node /path/to/crewdev/out/dist/cli/main.js run --full "需求描述"
node /path/to/crewdev/out/dist/cli/main.js status
node /path/to/crewdev/out/dist/cli/main.js resume <任务ID>
node /path/to/crewdev/out/dist/cli/main.js report <任务ID>
node /path/to/crewdev/out/dist/cli/main.js clean <任务ID>
node /path/to/crewdev/out/dist/cli/main.js clean --cache
```

- 默认是精简模式：没有架构师和第二个确认点，工程师一次完成，测试员把检查集中写成一个测试文件。证据核对、返工和结论规则与完整团队相同。在 5 个小任务的实测中，费用约为完整团队的四成，15 次结论都正确。
- `--full` 使用完整团队，增加架构师和方案确认，适合想先看方案的改动。
- 两个确认点可以选择：同意、提意见让它重做、在编辑器（`$EDITOR`）里直接改、放弃。
- 按 Ctrl+C 随时退出，之后用 `resume` 继续。进程崩溃、模型接口出错（如余额不足、网络中断）后同样可以继续。
- `clean` 删除任务的工作目录和已安装的依赖，保留分支、提交、日志和报告。分支需要你自己合并或删除。
- 配置在仓库的 `.crewdev/config.json`，`language` 可设为 `zh` 或 `en`。
- 任务数据在 `~/.crewdev/`，可用环境变量 `CREWDEV_HOME` 换位置。
- 中断时未完成的改动、测试员运行命令产生的改动，会存到 `refs/crewdev/backup/` 下，不会直接丢掉。

### 使用真实模型

默认是不花钱的模拟模型 `demo/scripted`，只写示例文件。要用真实模型，修改 `.crewdev/config.json`，四个角色可以各用各的：

```json
{
  "language": "zh",
  "roles": {
    "productManager": { "model": "deepseek/deepseek-v4-flash" },
    "architect": { "model": "deepseek/deepseek-v4-flash" },
    "engineer": { "model": "deepseek/deepseek-v4-flash" },
    "tester": { "model": "deepseek/deepseek-v4-flash" }
  },
  "pricing": {
    "currency": "USD",
    "models": { "deepseek/deepseek-v4-flash": { "input": 0.3, "cachedInput": 0.006, "output": 1.2 } }
  }
}
```

- 密钥只从环境变量读取（DeepSeek 是 `DEEPSEEK_API_KEY`），不要写进配置。
- 价格是每百万 token 的单价，请以供应商官网为准；没填价格时费用显示「未知」。没有价格时费用上限不生效。
- `budget` 设置每个任务的上限：`maxCost`（费用）和 `maxTokens`（默认 200 万），`null` 表示不限。用到 80% 时提醒，达到上限时暂停并询问。用量在每次调用结束后才知道，所以可能略微超出。
- 每个任务使用全新的目录，需要依赖的项目通常要先安装一次，会请你确认。第一次要下载，网络慢时可能等几分钟；同一仓库之后的任务会使用共用的下载缓存，通常快很多。任务结束后可以用 `clean <任务ID>` 释放空间，用 `clean --cache` 清理下载缓存。
- Python 项目如果要用虚拟环境，Debian 或 Ubuntu 需要先安装 `python3-venv`。
- `commands` 里可以设置：`allow`（跳过确认的命令前缀）、`timeoutSeconds`（默认 300 秒；联网命令至少 15 分钟）、`isolation`（`auto` 或 `off`）、`readOnlyPaths`（隔离环境里额外可读的路径）、`env`（允许传给命令的环境变量名）。

## 开发

```bash
corepack pnpm typecheck && corepack pnpm test
```

云端版（开发中，还没有部署）的后台在 `src/server/`，网页在 `web/`，设计和进度见 [`docs/cloud-decisions.md`](docs/cloud-decisions.md)。相关测试需要 Docker：`corepack pnpm test:sandbox`、`corepack pnpm test:server`。

### 代码结构

| 目录 | 内容 |
|---|---|
| `src/engine` | 核心引擎，只提供接口和事件流，不向终端输出 |
| `src/cli` | 命令行界面，只使用引擎的公开入口 |
| `src/sandbox` | 云端沙箱：Docker 和 E2B |
| `src/server` | 云端后台：账号、密钥、任务、接口、推送 |
| `web` | 云端的网页控制台 |
| `test` | 模拟模型测试，不联网、不花钱 |
| `test-sandbox`、`test-server` | 沙箱和后台测试，需要 Docker |
| `test-live` | 真实模型测试和对比评测 |
| `examples` | 5 个示例任务，带隐藏检查和参考答案 |

真实模型测试会产生费用，只能手动运行：`corepack pnpm build && node test-live/small-task.mjs --spend-money`。

技术决策见 [docs/decisions.md](docs/decisions.md)。
