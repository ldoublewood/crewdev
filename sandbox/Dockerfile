# 云端沙箱的统一环境，Docker 和 E2B 共用这一份定义。
FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git iproute2 procps python3 python3-pip python3-venv ripgrep \
  && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /workspace && chown node:node /workspace

USER node
WORKDIR /workspace
