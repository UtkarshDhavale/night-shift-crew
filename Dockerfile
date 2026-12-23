FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates gpgv python3 python3-pip python3-pytest \
    && rm -rf /var/lib/apt/lists/*
RUN useradd -m dev
USER dev
RUN curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --output /tmp/tirion-install.sh https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh \
    && echo "a23306f3cc679eca5a225a3b2da5a92ebcfccba6db4b08c02101a98c74ad34fb  /tmp/tirion-install.sh" | sha256sum --check --status \
    && sh /tmp/tirion-install.sh --no-app --no-shell-update \
    && rm /tmp/tirion-install.sh
ENV PATH="/home/dev/.local/bin:${PATH}"
WORKDIR /workspace
USER root
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && chown -R dev:dev /workspace/node_modules
USER dev
