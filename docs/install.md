# 安装部署

## 需要准备

| | 演示模式 | 网页版 | 本机命令行 |
|---|---|---|---|
| [Node.js](https://nodejs.org) 22.13 以上、[Git](https://git-scm.com) | 需要 | 需要 | 需要 |
| [Docker](https://docs.docker.com/get-started/get-docker/)，已启动 | 需要 | 需要 | 不需要 |
| GitHub 账号 | 不需要 | 需要 | 不需要 |
| 模型密钥，例如 [DeepSeek](https://platform.deepseek.com) | 不需要 | 需要 | 需要 |

在 Linux 上开发和测试。macOS 和 Windows（WSL2）没有验证过。磁盘建议留出 5 GB。

先下载代码：

```bash
git clone https://github.com/ldoublewood/crewdev.git && cd crewdev
```

## 演示模式

```bash
node scripts/cloud-dev.mjs --demo
```

脚本会自动安装依赖、准备沙箱和数据库。第一次要下载内容，时间取决于网速；之后十几秒就能启动。按 `Ctrl+C` 停止，演示的数据和容器会一起清除。

## 网页版

```bash
node scripts/cloud-dev.mjs
```

第一次运行时跟着网页走，大约两分钟：

1. **创建 GitHub App。**打开终端里显示的网址，点“去 GitHub 创建”，再点 GitHub 页面上的 **Create GitHub App**。名称和权限都已填好，密钥由程序自动取回，不需要复制。
2. **选择仓库。**点“去选择仓库”，选 **Only select repositories**，勾选要用的仓库，点 **Install**。仓库里至少要有一个提交。
3. **登录。**安装后会自动回来登录。
4. **填写模型密钥。**在“密钥和仓库”页面选择厂商，粘贴密钥。

GitHub App 是 GitHub 给第三方程序授权的方式。这个 App 只属于你，只能读写你选中的仓库的内容和合并请求。

以后启动都用同一条命令，不再需要上面的步骤。按 `Ctrl+C` 会保存进度后停止，没做完的任务下次启动时继续。

> 浏览器要和后台在同一台电脑上。后台在远程服务器上时，先在自己的电脑上运行 `ssh -L 8787:127.0.0.1:8787 用户名@服务器`，再打开 `http://127.0.0.1:8787`。

### 增加或更换仓库

在“密钥和仓库”页面点“在 GitHub 上选择仓库”，保存后回来点“刷新列表”。

### 使用命令行操作网页版

先按下面安装命令行，然后运行 `crewdev login http://127.0.0.1:8787`。用法见[使用说明](usage.md#从命令行使用网页版)。

## 本机命令行

```bash
corepack pnpm install && corepack pnpm build && npm link
```

`npm link` 让你可以在任何目录使用 `crewdev` 命令。提示没有权限（`EACCES`）时，可以不运行它，用 `node 项目位置/out/dist/cli/main.js` 代替 `crewdev`。

Linux 上建议安装 bubblewrap，让命令在系统隔离中运行。Debian 和 Ubuntu：

```bash
sudo apt install bubblewrap
```

然后按[使用说明](usage.md#本机命令行)配置模型。

## 数据放在哪里

| 内容 | 位置 |
|---|---|
| 网页版的配置和密钥 | `.env.cloud`、`.env.cloud.pem`（只有你自己能读，不会提交到 Git） |
| 网页版的数据库 | Docker 卷 `crewdev-dev-pg` |
| 网页版任务的代码 | `out/cloud-data/` |
| 本机命令行的任务 | `~/.crewdev/` |

**不要弄丢 `.env.cloud`**：里面有加密模型密钥用的主密钥和数据库密码，丢了就打不开以前的数据。

不要删除整个 `out/` 目录，网页版没做完的任务和未推送的代码在里面。

### 备份

先按 `Ctrl+C` 停止网页版，再运行：

```bash
mkdir -p ~/crewdev-backup && docker start crewdev-dev-pg && sleep 3 && docker exec crewdev-dev-pg pg_dump -U postgres -Fc postgres > ~/crewdev-backup/database.dump && tar -czf ~/crewdev-backup/files.tar.gz --ignore-failed-read .env.cloud .env.cloud.pem out/cloud-data
```

备份里有密钥，请放在安全的地方。如果当初是手工创建的 GitHub App，私钥 `.pem` 文件不在里面，要另外保存。恢复流程还没有演练过，计划在内测准备阶段完成。

## 升级

停止后运行：

```bash
git pull && corepack pnpm install && node scripts/cloud-dev.mjs
```

数据库结构会自动更新。升级前建议先备份。

## 卸载

下面的命令会**永久删除**网页版的全部任务和配置，已经推送到 GitHub 的内容不受影响。先停止网页版，再在项目目录里运行：

```bash
docker ps -aq --filter label=crew.namespace=crewdev-dev | xargs -r docker rm -f; docker network ls -q --filter label=crew.namespace=crewdev-dev | xargs -r docker network rm; docker rm -f crewdev-dev-pg; docker volume rm crewdev-dev-pg; docker image rm crewdev-sandbox:dev; rm -rf .env.cloud .env.cloud.pem out/cloud-data
```

然后在 GitHub 的 Settings → Developer settings → GitHub Apps 里删除创建的 App。安装过命令行的，再运行 `npm unlink -g crewdev`。

## 常见问题

| 现象 | 处理 |
|---|---|
| Docker 没有运行，或者没有权限 | 启动 Docker。Linux 上把自己加入 `docker` 用户组后重新登录，或使用 rootless Docker |
| 端口 8787 已被占用 | 停掉占用它的程序。第一次运行前也可以换端口，例如 `PORT=9000 node scripts/cloud-dev.mjs`，之后每次都要用同一个端口，因为 GitHub App 里记录了它 |
| 登录后提示“没有开放注册” | 只有 App 的所有者能登录。确认浏览器里登录的是同一个 GitHub 账号 |
| 登录时提示已过期 | 地址要用 `127.0.0.1`，不要用 `localhost`，然后重新点登录 |
| 看不到仓库 | 见上面的“增加或更换仓库” |
| 任务提示仓库“还没有任何提交” | 先在 GitHub 上给仓库添加一个文件，例如 README |
| 任务停下来，提示模型接口出错 | 检查密钥和余额，处理好后点“继续任务” |
| 提示找不到配置文件，但数据库还在 | 把 `.env.cloud` 放回项目目录。不需要旧数据时，按提示删除数据库后重新开始 |
| 安装依赖时出现 `Packages awaiting approval` | 只是提示，不用处理 |

## 手工创建 GitHub App

一般用不到。自动创建失败，或者想用已有的 App 时：

1. 在 GitHub 的 Settings → Developer settings → GitHub Apps 点 **New GitHub App**，这样填：

   | 栏目 | 填写 |
   |---|---|
   | Homepage URL | `http://127.0.0.1:8787` |
   | Callback URL | `http://127.0.0.1:8787/auth/callback` |
   | Request user authorization (OAuth) during installation | 不勾选 |
   | Setup URL | `http://127.0.0.1:8787/auth/login`，并勾选 Redirect on update |
   | Webhook → Active | 不勾选，URL 留空 |
   | Repository permissions | Contents：Read and write；Pull requests：Read and write；Metadata：Read-only |
   | Where can this GitHub App be installed? | Only on this account |

2. 生成 Client secret 和 Private key（会下载一个 `.pem` 文件，请放在固定的位置）。
3. 运行 `node scripts/cloud-dev.mjs --manual`，按提示填写。
4. 在 App 页面点 **Install App**，选择仓库。

## 部署给多人使用

**目前还不支持。**一条命令启动的网页版只监听本机，沙箱也没有强制限制内存和 CPU，不能直接开放给别人。

计划中的内测环境需要两台服务器（后台和沙箱分开）、HTTPS、gVisor 加固的沙箱、邀请码、用量限制，以及备份演练，并在开放前请专业人员做独立的安全检查。设计见[云端版技术决策](cloud-decisions.md)，后台支持的全部配置项见 [`src/server/config.ts`](../src/server/config.ts)。
