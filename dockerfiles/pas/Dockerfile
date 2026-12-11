FROM base AS pas-base

USER root

RUN mkdir -p \
        /home/linuxbrew/.config/pi-agent-studio \
        /home/linuxbrew/.local/share/pi-agent-studio \
        /home/linuxbrew/.local/state/pi-agent-studio \
        /home/linuxbrew/.cache/pi-agent-studio && \
    chown -R linuxbrew:linuxbrew /home/linuxbrew/.config /home/linuxbrew/.local /home/linuxbrew/.cache/pi-agent-studio

USER linuxbrew

FROM devbase AS dev

USER root

RUN mkdir -p \
        /home/linuxbrew/.config/pi-agent-studio \
        /home/linuxbrew/.local/share/pi-agent-studio \
        /home/linuxbrew/.local/state/pi-agent-studio \
        /home/linuxbrew/.cache/pi-agent-studio && \
    chown -R linuxbrew:linuxbrew /home/linuxbrew/.config /home/linuxbrew/.local /home/linuxbrew/.cache/pi-agent-studio

USER linuxbrew

FROM pas-base AS deploy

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
