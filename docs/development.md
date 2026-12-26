# 开发说明

## 准备

```bash
corepack pnpm install
```

想把 `node_modules` 集中放到 `out/` 下，在安装前执行 `mkdir -p out/node_modules && ln -sfn out/node_modules node_modules`。所有编译和测试产物都在 `out/`，不提交到 Git。

## 测试

| 命令 | 内容 | 需要 |
|---|---|---|
| `corepack pnpm typecheck` | 类型检查 | |
| `corepack pnpm test` | 引擎和本机命令行 | |
| `corepack pnpm test:sandbox` | 沙箱接口，以及引擎在沙箱里的行为 | Docker、沙箱镜像 |
| `corepack pnpm test:server` | 后台、网页、云端命令行、演示模式 | Docker、沙箱镜像、Chromium（可用 `CHROMIUM_PATH` 指定） |

以上都使用模拟模型，不花钱。沙箱镜像用 `docker build -t crewdev-sandbox:dev sandbox` 生成，运行过演示模式的话已经有了。

`SANDBOX_PROVIDER=e2b corepack pnpm test:sandbox` 改用 E2B 云端沙箱，会消耗账号额度，需要 `E2B_API_KEY`，并先运行 `node sandbox/build-e2b-template.mjs`。

`test-live` 里是真实模型的测试，**会产生费用**，只能手动运行，用法写在每个文件开头。

## 在容器里运行改过的代码

```bash
docker compose up -d --build
```

所有环境只维护一份 `docker-compose.yml` 和一份 `.env.example`。新增参数时，要在 `.env.example` 里写清楚用途，并用【生产】标出建议值；`test-server/setup.test.ts` 会检查有没有遗漏。

## 代码结构

| 目录 | 内容 |
|---|---|
| `src/engine` | 核心引擎：流程、角色、证据核对、报告。只提供接口和事件，不向终端输出 |
| `src/cli` | 命令行界面 |
| `src/sandbox` | 沙箱：Docker 和 E2B 两种实现 |
| `src/server` | 后台：账号、密钥、任务、接口、推送 |
| `src/demo` | 演示模式：模拟的 GitHub 和预先写好的模型回答 |
| `web` | 网页（React） |
| `sandbox` | 沙箱镜像 |
| `examples` | 5 个示例任务，带隐藏检查和参考答案 |

依赖方向是固定的：引擎不知道沙箱和后台，正式后台不引用演示代码，由 `test/boundaries.test.ts` 检查。

产品名称集中在 `src/product.ts`，正式名称确定后改那里，以及 `package.json` 的 `name` 和 `bin`、网页和文档里的文字。

## 技术决策与记录

- [第一版技术决策](decisions.md)
- [云端版技术决策](cloud-decisions.md)：架构、威胁分析、各里程碑的实现和限制
- [评测结果](evaluation.md)
- 需求原文：[第一版](../.enter/prompt.md)、[云端版](../.enter/prompt-cloud.md)
