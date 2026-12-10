FROM homebrew/brew:latest AS base

USER linuxbrew

ENV PATH=/home/linuxbrew/.linuxbrew/bin:/home/linuxbrew/.linuxbrew/sbin:/home/linuxbrew/.local/bin:$PATH

RUN brew update && \
    brew install -y \
        node \
        git \
        ripgrep \
        curl \
        docker \
        docker-compose \
        docker-buildx && \
    brew cleanup && \
    mkdir -p /home/linuxbrew/.docker/cli-plugins && \
    for plugin in /home/linuxbrew/.linuxbrew/lib/docker/cli-plugins/*; do \
        ln -sfn "$plugin" "/home/linuxbrew/.docker/cli-plugins/$(basename "$plugin")"; \
    done && \
    node --version && \
    git --version && \
    rg --version && \
    curl --version && \
    docker --version && \
    docker compose version && \
    docker buildx version

USER root

RUN mkdir -p \
        /home/linuxbrew/.config/pi-agent-studio \
        /home/linuxbrew/.local/share/pi-agent-studio \
        /home/linuxbrew/.local/state/pi-agent-studio \
        /home/linuxbrew/.cache/pi-agent-studio && \
    chown -R linuxbrew:linuxbrew /home/linuxbrew/.config /home/linuxbrew/.local /home/linuxbrew/.cache/pi-agent-studio

USER linuxbrew

FROM base AS dev

USER root

ENV PLAYWRIGHT_BROWSERS_PATH=/home/linuxbrew/.cache/ms-playwright

RUN rm -f /etc/apt/sources.list.d/github-cli.list && \
    npx -y playwright@1.64.1 install --with-deps chromium && \
    chown -R linuxbrew:linuxbrew /home/linuxbrew/.cache/ms-playwright

USER linuxbrew

FROM base AS deploy

USER root

RUN mkdir -p /app && chown -R linuxbrew:linuxbrew /app

USER linuxbrew

WORKDIR /app

COPY --from=sf --chown=linuxbrew:linuxbrew package.json package-lock.json ./StudioFramework/

RUN cd StudioFramework && npm ci --no-audit --no-fund

COPY --chown=linuxbrew:linuxbrew package.json package-lock.json ./pi-agent-studio/

RUN cd pi-agent-studio && npm ci --no-audit --no-fund

COPY --from=sf --chown=linuxbrew:linuxbrew src ./StudioFramework/src

COPY --chown=linuxbrew:linuxbrew tsconfig.json index.html vite.config.ts AGENTS.md ./pi-agent-studio/

COPY --chown=linuxbrew:linuxbrew public ./pi-agent-studio/public

COPY --chown=linuxbrew:linuxbrew src ./pi-agent-studio/src

COPY --chown=linuxbrew:linuxbrew skills ./pi-agent-studio/skills

COPY --chown=linuxbrew:linuxbrew bin ./pi-agent-studio/bin

RUN cd pi-agent-studio && npm run build

ENV PI_STUDIO_APP_DIR=/app
ENV PI_STUDIO_SERVE=dist

EXPOSE 17000

WORKDIR /app/pi-agent-studio

CMD ["node", "bin/pi-agent-studio.mjs", "daemon"]
