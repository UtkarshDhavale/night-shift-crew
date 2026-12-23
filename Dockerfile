FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates python3 python3-pip python3-pytest \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @future-agi/omega
RUN useradd -m dev
USER dev
RUN curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
ENV PATH="/home/dev/.local/bin:${PATH}"
WORKDIR /workspace
USER root
COPY package.json package-lock.json ./
RUN npm ci && chown -R dev:dev /workspace/node_modules
USER dev
