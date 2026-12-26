# 后台和网页的镜像。开发和生产使用同一个镜像，差别只在 .env。
FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build && pnpm prune --prod

FROM docker:29-cli AS docker

FROM node:24-bookworm-slim
# 后台用 git 管理可信仓库，用 docker 命令行管理沙箱
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /data && chown node:node /data \
  && printf '#!/bin/sh\nexec node /app/out/dist/server/admin.js "$@"\n' > /usr/local/bin/crewdev-admin && chmod +x /usr/local/bin/crewdev-admin
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/out ./out
COPY --from=build /app/examples ./examples
ENV NODE_ENV=production
CMD ["node", "out/dist/server/main.js"]
