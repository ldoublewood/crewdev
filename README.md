# crewdev（暂用名）

在终端里运行的多智能体软件团队。你用一句话描述需求，产品经理、架构师、工程师、测试员四个 agent 协作完成，最后交付一个 Git 分支和一份验收报告。

> **当前进度：里程碑 2（最小闭环）。** 只有按固定脚本回答的模拟模型，用来体验流程。它**不会**修改代码、执行命令、创建分支或生成验收报告，也不联网、不花钱。

## 安全提醒

本工具直接在你的电脑上运行，**不是真正的沙箱**。请只在你信任的仓库中使用。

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
node /path/to/crewdev/out/dist/cli/main.js status
node /path/to/crewdev/out/dist/cli/main.js resume <任务ID>
```

- 两个确认点可以选择：同意、提意见让它重做、在编辑器（`$EDITOR`）里直接改、放弃。
- 按 Ctrl+C 随时退出，之后用 `resume` 继续。
- 配置在仓库的 `.crewdev/config.json`，`language` 可设为 `zh` 或 `en`。
- 任务数据在 `~/.crewdev/`，可用环境变量 `CREWDEV_HOME` 换位置。

## 开发

```bash
corepack pnpm typecheck && corepack pnpm test
```

技术决策见 [docs/decisions.md](docs/decisions.md)。
