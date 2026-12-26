#!/usr/bin/env bash
# 把以前用 scripts/cloud-dev.mjs 启动的网页版迁移到 docker compose。只需要运行一次。
# 会保留登录状态、任务、模型密钥和 GitHub App；旧的数据库和文件不会删除。
set -euo pipefail
cd "$(dirname "$0")/.."
old=${OLD:-crewdev-dev-pg}
fail() { echo "没有迁移：$1" >&2; exit 1; }

[ -f .env.cloud ] || fail '没有找到旧的配置 .env.cloud'
[ ! -e .env ] || fail '.env 已经存在。请先把它移走，免得被覆盖'
if curl -sf -m 3 -o /dev/null "http://127.0.0.1:${APP_PORT:-8787}/health"; then fail '后台还在运行，请先在它的终端按 Ctrl+C 停止'; fi

echo '生成 .env……'
# shellcheck disable=SC1091
. ./.env.cloud
umask 077
cp .env.example .env
set_value() { sed -i "s|^$1=.*|$1=$2|" .env; }
for name in GITHUB_APP_SLUG GITHUB_APP_ID GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET ALLOWED_LOGINS MASTER_KEY; do set_value "$name" "${!name}"; done
set_value GITHUB_PRIVATE_KEY_BASE64 "$(base64 -w0 "$GITHUB_PRIVATE_KEY_FILE")"
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
set_value SANDBOX_DOCKER_SOCKET "${endpoint#unix://}"

echo '构建镜像（第一次需要几分钟）……'
docker compose build --quiet
docker compose create --quiet-pull
echo '复制任务文件和数据库……'
[ ! -d out/cloud-data ] || docker compose cp out/cloud-data/. app:/data/
docker start "$old" >/dev/null
docker compose up -d --wait db
docker compose exec -T db psql -U crewdev -qc 'create role crewdev_user nologin'
docker exec "$old" pg_dump -U postgres --no-owner postgres | docker compose exec -T db psql -U crewdev -q -v ON_ERROR_STOP=1 >/dev/null
docker compose exec -T db psql -U crewdev -qc "update task_state set value = replace(value, '$PWD/out/cloud-data', '/data') where key = 'worktree'"
docker stop "$old" >/dev/null
docker compose up -d --wait app
echo "迁移完成，请在浏览器中打开 $(sed -n 's/^PUBLIC_URL=//p' .env)"
