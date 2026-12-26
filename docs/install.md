# 安装部署

## 需要准备

| | 演示模式 | 网页版 | 本机命令行 |
|---|---|---|---|
| [Docker](https://docs.docker.com/get-started/get-docker/)，已启动，含 Compose 2.20 以上 | 需要 | 需要 | 不需要 |
| [Node.js](https://nodejs.org) 22.13 以上 | 不需要 | 不需要 | 需要 |
| [Git](https://git-scm.com) | 下载代码时使用 | 下载代码时使用 | 需要 |
| GitHub 账号 | 不需要 | 需要 | 不需要 |
| 模型密钥，例如 [DeepSeek](https://platform.deepseek.com) | 不需要 | 需要 | 需要 |

在 Linux 上开发和测试。macOS 和 Windows（WSL2）没有验证过。磁盘建议留出 5 GB。

先下载代码：

```bash
git clone https://github.com/ldoublewood/crewdev.git && cd crewdev
```

## 所有环境共用一份配置

演示、开发和生产使用同一份 [`docker-compose.yml`](../docker-compose.yml)，差别全部在 `.env` 里：

1. 复制 [`.env.example`](../.env.example) 为 `.env`。**默认就是开发环境的参数，不用修改就能启动。**
2. 需要其他环境时，修改 `.env` 里的参数。每个参数都有说明，标着【生产】的是生产环境的建议值。

`.env` 里有密钥，已被 Git 忽略，不要提交。

> Docker 接口不在默认位置时（例如 rootless Docker），要修改 `.env` 里的 `SANDBOX_DOCKER_SOCKET`。用 `docker context inspect --format '{{.Endpoints.docker.Host}}'` 查看位置，去掉开头的 `unix://`。设置了环境变量 `DOCKER_HOST` 时以它为准。

## 演示模式

```bash
cp -n .env.example .env; CREW_MODE=demo docker compose up --build
```

打开 `http://localhost:8787`。第一次要下载和构建镜像，需要几分钟；之后约十秒就能启动。按 `Ctrl+C` 停止。

演示使用单独的数据库和目录，每次启动都是全新的状态。想和正式的网页版同时运行，见[演示指南](demo.md#和正式的网页版同时运行)。

## 网页版

### 启动

```bash
cp -n .env.example .env; docker compose up -d --build && docker compose logs -f app
```

第一次启动时，日志里会显示一个网址。打开它，大约两分钟完成设置：

1. **创建 GitHub App。**点“去 GitHub 创建”，再点 GitHub 页面上的 **Create GitHub App**。名称和权限都已填好，密钥由程序自动取回，不需要复制。
2. **选择仓库。**点“去选择仓库”，选 **Only select repositories**，勾选要用的仓库，点 **Install**。仓库里至少要有一个提交。
3. **登录。**安装后会自动回来登录。
4. **填写模型密钥。**在 `.env` 里填写 `PLATFORM_DEEPSEEK_API_KEY`，运行 `docker compose up -d`。所有用户的模型费用都由它支付，见[额度](#额度)。

看日志时按 `Ctrl+C` 只是退出查看，后台会继续运行。

GitHub App 是 GitHub 给第三方程序授权的方式。这个 App 只属于你，只能读写你选中的仓库的内容和合并请求。每套部署只需要一个，由部署的人创建，见[给别人使用时，GitHub App 由谁创建](#给别人使用时github-app-由谁创建)。

### 日常操作

| 要做什么 | 命令 |
|---|---|
| 启动 | `docker compose up -d` |
| 停止（保存进度，数据保留） | `docker compose down` |
| 查看状态 | `docker compose ps` |
| 查看日志 | `docker compose logs -f app` |
| 修改 `.env` 后生效 | `docker compose up -d` |

停止时没做完的任务，下次启动会接着做。**不要加 `-v`**，它会删除全部数据。

> 浏览器要和后台在同一台电脑上。开发环境的后台在远程服务器上时，先在自己的电脑上运行 `ssh -L 8787:127.0.0.1:8787 用户名@服务器`，再打开 `http://127.0.0.1:8787`。

### 增加或更换仓库

在“额度和仓库”页面勾选确认，点“在 GitHub 上选择仓库”，保存后回来点“刷新列表”。

### 使用命令行操作网页版

先按下面安装命令行，然后运行 `crewdev login http://127.0.0.1:8787`。用法见[使用说明](usage.md#从命令行使用网页版)。

## 生产环境

**还没有在真实服务器上部署过。**下面的步骤已经准备好，但其中的 gVisor 和沙箱服务器连接没有条件测试。正式给别人使用之前，还缺少监控、访问频率限制和删除账号的功能，也需要请专业人员做一次独立的安全检查。

### 服务器

| 服务器 | 用途 | 建议配置 |
|---|---|---|
| 后台 | 网页、数据库、密钥 | 2 核 4 GB |
| 沙箱 | 只运行用户的代码，不放任何密钥 | 4 核 8 GB，安装 Docker 和 [gVisor](https://gvisor.dev/docs/user_guide/install/) |

**目前请使用 E2B，不需要沙箱服务器。**自建沙箱服务器必须使用 gVisor，而现在的代码配合 gVisor 时，安装依赖预计会失败：沙箱靠容器名查找联网代理，但 [gVisor 不支持在 Docker 自建网络里按名字查找](https://gvisor.dev/docs/user_guide/faq/)；在沙箱运行中接入代理网络是否有效也没有验证。要先修改代码并在真实服务器上测试。

使用 E2B 前，先生成一次模板（使用你的 E2B 账号额度）：`corepack pnpm install && E2B_API_KEY=你的密钥 node sandbox/build-e2b-template.mjs`。

### 步骤

1. 准备一个域名，解析到后台服务器，开放 80 和 443 端口。
2. 使用沙箱服务器时，在它上面开启 [Docker 的加密远程连接](https://docs.docker.com/engine/security/protect-access/)，**只允许后台服务器访问 2376 端口**，再生成沙箱镜像：`docker build -t 镜像名 sandbox`。
3. 在后台服务器上复制 `.env.example` 为 `.env`，把每个标有【生产】的参数改成建议值。至少要改这些：

   | 参数 | 改成 |
   |---|---|
   | `COMPOSE_PROFILES` | `https` |
   | `RESTART_POLICY` | `unless-stopped` |
   | `APP_USER` | `1000:1000` |
   | `PUBLIC_URL`、`DOMAIN` | `https://你的域名`、`你的域名` |
   | `DB_PASSWORD` | `openssl rand -hex 24` 的结果 |
   | `PLATFORM_DEEPSEEK_API_KEY` | 试用专用账号的密钥，只充值少量余额 |
   | `USER_QUOTA_USD` | 每个用户的总额度，默认 `10` |
   | `SANDBOX_NAMESPACE` | `crewdev-prod` |
   | `SANDBOX_DOCKER_SOCKET` | `/dev/null` |
   | `SANDBOX_DOCKER_HOST` | `tcp://沙箱服务器内网地址:2376` |
   | `SANDBOX_DOCKER_TLS_VERIFY`、`SANDBOX_DOCKER_CERTS` | `1`、证书所在的目录 |
   | `SANDBOX_IMAGE` | 第 2 步的镜像名 |
   | `SANDBOX_RUNTIME` | `runsc` |
   | `SANDBOX_ALLOW_UNENFORCED_LIMITS` | `false` |

   使用 E2B 时，沙箱部分只需要设置 `SANDBOX_PROVIDER=e2b`、`E2B_API_KEY`、`E2B_TEMPLATE` 和 `SANDBOX_DOCKER_SOCKET=/dev/null`。

4. 启动：`docker compose up -d --build && docker compose logs -f app`，打开日志里的网址完成设置。

`PUBLIC_URL` 不是本机地址时，程序会检查关键设置。还在使用默认密码、没有 HTTPS、沙箱隔离不够等情况下会**拒绝启动**，并列出要改的参数。

测试环境（stage）暂时没有证书时，在 `.env` 里设置 `ALLOW_INSECURE_HTTP=true`，就可以使用 `http://` 地址，同时把 `BIND_ADDRESS` 改成服务器的内网地址。它只放开 HTTPS 这一项，其他检查照常进行。登录信息在网络上没有加密，只能在可信网络里使用，有证书后改回 `false`。

### 给别人使用时，GitHub App 由谁创建

**由你（部署网站的人）创建，整个网站只需要一个。**用户不用创建任何东西，和平时在其他网站点“用 GitHub 登录”一样。

| | 谁来做 | 做几次 |
|---|---|---|
| 创建 GitHub App | 部署网站的人 | 每套部署一次 |
| 登录并选择授权哪些仓库 | 每个用户 | 第一次使用时，之后可以随时更改 |
| 填写模型密钥 | 部署网站的人 | 一次，模型费用由你支付，每个用户有额度 |

用户之间互相隔离，每个人只能使用自己授权的仓库。别人下载代码自己部署一套时，才需要创建他们自己的 App。

需要注意：

1. **正式环境单独创建一个 App。**App 里记录了网站地址，开发环境的那个指向 `127.0.0.1`，不能共用。先把 `PUBLIC_URL` 改成正式地址再启动，就会引导你新建。
2. **把 App 改成公开。**新建的 App 默认只有创建者能安装。在 GitHub 的 App 设置里点 Advanced → Make public，其他人才能安装到自己的仓库。公开只表示别人可以安装，能不能注册仍由下面的设置决定。
3. **保管好 App 的私钥。**拿到它的人，可以读写所有用户授权给这个 App 的仓库。它保存在数据卷和备份里，这也是沙箱必须放在另一台服务器上的原因之一。

### 更改网站地址

GitHub App 只在创建时记录网站地址，之后修改 `PUBLIC_URL`（包括从 `http` 换成 `https`）不会同步过去。要用创建 App 的账号打开 [App 列表](https://github.com/settings/apps)，进入这个 App，修改这三项并保存：

| 设置项 | 值 |
|---|---|
| Homepage URL | `PUBLIC_URL` 的值 |
| Callback URL | `PUBLIC_URL` 加上 `/auth/callback` |
| Setup URL | `PUBLIC_URL` 加上 `/auth/login` |

Callback URL 必须完全一致，包括 `http` 或 `https`、端口，末尾不能多出 `/`。改好后从网站首页重新登录，不要刷新报错的页面。登录没有完成时，邀请码不会被消耗，可以继续使用。

向别人求助时，只提供网址和错误提示，**不要用浏览器的“复制为 cURL”**：里面有 GitHub 的登录信息，别人拿到后可以冒用你的账号。

### 额度

用户不需要提供自己的模型密钥，费用由你的 `PLATFORM_DEEPSEEK_API_KEY` 支付。每个用户的总额度由 `USER_QUOTA_USD` 决定，默认 10 美元，用完为止，不会每月恢复。

| 要做什么 | 命令 |
|---|---|
| 查看每个用户的用量 | `docker compose exec app crewdev-admin user list` |
| 给某个用户改成 20 美元 | `docker compose exec app crewdev-admin user quota 用户名 20` |
| 停用某个用户 | `docker compose exec app crewdev-admin user quota 用户名 0` |
| 恢复默认额度 | `docker compose exec app crewdev-admin user quota 用户名 default` |

修改立即生效。额度用完时，进行中的任务保存进度后停下，增加额度后用户点“继续任务”接着做。停用只是不能再使用模型，用户仍然可以登录、查看和推送已完成的任务。

金额是按官网价格估算的，不是账单。实际花费可能略微超过额度，原因见[设计说明](cloud-decisions.md#14-平台提供模型密钥和用户额度2026-12-26)。所以**请单独开一个模型账号，只充值能承受的金额**，这是最后一道保险。

### 谁可以注册

由 `.env` 里的 `REGISTRATION` 决定，修改后运行 `docker compose up -d` 生效：

| `REGISTRATION` | 谁能注册 | 适合 |
|---|---|---|
| `invite`（默认） | 有邀请码的人，每个邀请码只能注册一个用户 | 给少数人试用 |
| `closed` | 不接受新用户，只有 `ALLOWED_LOGINS` 里的人能登录 | 只给自己用，或暂停使用 |
| `open` | 任何人 | 对公众开放。只能用 E2B 沙箱，否则拒绝启动 |

`ALLOWED_LOGINS` 里的人不需要邀请码。留空时，只有 GitHub App 的所有者不需要。自己填写时不要漏掉自己。

### 邀请码

在后台运行时执行：

```bash
docker compose exec app crewdev-admin invite create --count 5 --days 30 --note "第一批试用"
```

它会列出邀请码和对应的邀请链接，把其中一个发给对方即可。**邀请码只显示这一次**，数据库里不保存原文，请马上记下来。三个选项都可以省略，默认生成 1 个，30 天内有效。

对方打开链接，用 GitHub 登录，就完成了注册。邀请码只在第一次注册时使用，以后直接登录。

| 要做什么 | 命令 |
|---|---|
| 查看哪些用过、被谁用了 | `docker compose exec app crewdev-admin invite list` |
| 作废还没有使用的 | `docker compose exec app crewdev-admin invite revoke 编号` |

邀请码等于注册资格，谁先用就是谁的。请单独发给每个人，不要发在群里。

作废邀请码不影响已经注册的用户，目前也还没有停用单个用户的命令。需要暂停所有人时，运行 `docker compose stop app`。

**目前还不能对公众开放。**用户限额、防滥用、监控告警和数据删除都还没有做，别人可能占满资源，产生的沙箱费用由你承担。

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
| 网页版的参数和密钥 | `.env`（已被 Git 忽略） |
| 网页版的数据库 | Docker 卷 `crewdev_db` |
| 任务的代码、GitHub App 的私钥 | Docker 卷 `crewdev_data` |
| HTTPS 证书 | Docker 卷 `crewdev_certificates` |
| 本机命令行的任务 | `~/.crewdev/` |

### 备份

网页版运行时执行：

```bash
mkdir -p backup && chmod 700 backup && docker compose exec -T db pg_dump -U crewdev -Fc crewdev > backup/database.dump && docker compose cp app:/data backup/ && cp .env backup/env
```

备份里有密钥，请转移到别的机器上妥善保存。

### 恢复

在一台全新的机器上下载代码，把 `backup` 目录放进项目目录，然后：

```bash
cp backup/env .env && docker compose build && docker compose create && docker compose cp backup/data/. app:/data/ && docker compose up -d --wait db && docker compose exec -T db psql -U crewdev -qc 'create role crewdev_user nologin' && docker compose exec -T db pg_restore -U crewdev -d crewdev --exit-on-error < backup/database.dump && docker compose up -d
```

## 升级

```bash
git pull && docker compose up -d --build
```

数据库结构会自动更新。升级前先备份。也要对照新的 `.env.example`，看看有没有新增的参数；缺少参数时 compose 会给出提示。

如果 `APP_USER` 从 `0:0` 改成了 `1000:1000`，先修正旧数据的所有者：`docker compose run --rm --no-deps --user 0:0 app chown -R 1000:1000 /data`。

## 卸载

下面的命令会**永久删除**网页版的全部任务和密钥，已经推送到 GitHub 的内容不受影响：

```bash
docker compose down -v --rmi local; docker ps -aq --filter label=crew.namespace=crewdev | xargs -r docker rm -f; docker network ls -q --filter label=crew.namespace=crewdev | xargs -r docker network rm; rm -f .env
```

改过 `SANDBOX_NAMESPACE` 的，把命令里的 `crew.namespace=crewdev` 换成对应的名字。

然后在 GitHub 的 Settings → Developer settings → GitHub Apps 里删除创建的 App。安装过命令行的，再运行 `npm unlink -g crewdev`。

## 常见问题

| 现象 | 处理 |
|---|---|
| 提示 `variable is not set` | 还没有 `.env`，或者它缺少新增的参数。对照 `.env.example` 补上 |
| 任务停下来，提示连接 Docker 失败 | `SANDBOX_DOCKER_SOCKET` 的位置不对，见[上面的说明](#所有环境共用一份配置) |
| 打开网页显示“还没有完成设置” | 用 `docker compose logs app` 查看完整的网址，它包含一个代码。每次重启都会变 |
| 端口 8787 已被占用 | 同时修改 `.env` 里的 `APP_PORT` 和 `PUBLIC_URL`。要在创建 GitHub App 之前改，因为 App 里记录了地址 |
| 登录后提示需要邀请码 | 新用户要先有[邀请码](#邀请码)。自己登录也这样提示时，检查 `ALLOWED_LOGINS` 有没有漏掉自己 |
| 登录后提示“不接受新用户” | `REGISTRATION` 是 `closed`，见[谁可以注册](#谁可以注册) |
| 登录时 GitHub 显示 404 | 多半是 App 还没有公开，只有创建者能授权。用创建 App 的账号打开 [App 列表](https://github.com/settings/apps)，进入这个 App，点 Advanced → Make public。仍然是 404 时，核对网址里的 `client_id` 与 App 设置页的 Client ID 是否一致 |
| 登录时 GitHub 提示 `The redirect_uri is not associated with this application` | App 里登记的地址和 `PUBLIC_URL` 不一致，见[更改网站地址](#更改网站地址) |
| 登录时提示已过期 | 浏览器地址要和 `PUBLIC_URL` 完全一致，默认是 `127.0.0.1`，不要用 `localhost` |
| 看不到仓库 | 见上面的“增加或更换仓库” |
| 任务提示仓库“还没有任何提交” | 旧版本不支持空仓库，更新后重新新建任务即可。暂时不能更新时，先在 GitHub 上给仓库添加一个文件，例如 README |
| 任务停下来，提示模型接口出错 | 由管理员检查平台密钥和余额（`docker compose logs app` 里有原因），处理好后用户点“继续任务” |
| 提示“额度已用完” | 管理员用[下面的命令](#额度)增加，然后用户点“继续任务” |
| 提示“管理员还没有配置模型” | `.env` 里没有填写 `PLATFORM_DEEPSEEK_API_KEY` |
| 改了 `DB_PASSWORD` 后连不上数据库 | 密码只在第一次启动时生效。改回原来的，或在数据库里同时修改 |

## 手工创建 GitHub App

一般用不到。自动创建失败，或者想用已有的 App 时使用。下面是开发环境的地址，其他环境换成自己的 `PUBLIC_URL`：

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

2. 生成 Client secret 和 Private key（会下载一个 `.pem` 文件）。
3. 在 `.env` 里填写 GitHub App 的五个参数，私钥用 `base64 -w0 文件.pem` 转换。只要填了 `GITHUB_APP_ID`，就不会再出现一键创建的页面。
4. 在 App 页面点 **Install App**，选择仓库，再运行 `docker compose up -d`。
