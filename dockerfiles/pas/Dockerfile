FROM base AS pas-base

USER root

RUN mkdir -p \
        /home/sf/.config/pi-agent-studio \
        /home/sf/.local/share/pi-agent-studio \
        /home/sf/.local/state/pi-agent-studio \
        /home/sf/.cache/pi-agent-studio && \
    chown -R sf:sf /home/sf/.config /home/sf/.local /home/sf/.cache/pi-agent-studio

USER sf

FROM devbase AS dev

USER root

RUN mkdir -p \
        /home/sf/.config/pi-agent-studio \
        /home/sf/.local/share/pi-agent-studio \
        /home/sf/.local/state/pi-agent-studio \
        /home/sf/.cache/pi-agent-studio && \
    chown -R sf:sf /home/sf/.config /home/sf/.local /home/sf/.cache/pi-agent-studio

USER sf

FROM pas-base AS deploy

USER root

RUN mkdir -p /app && chown -R sf:sf /app

USER sf

WORKDIR /app

COPY --from=sf --chown=sf:sf package.json package-lock.json ./StudioFramework/

RUN cd StudioFramework && npm ci --no-audit --no-fund

COPY --chown=sf:sf package.json package-lock.json ./pi-agent-studio/

RUN cd pi-agent-studio && npm ci --no-audit --no-fund

COPY --from=sf --chown=sf:sf src ./StudioFramework/src

COPY --chown=sf:sf tsconfig.json index.html vite.config.ts AGENTS.md ./pi-agent-studio/

COPY --chown=sf:sf public ./pi-agent-studio/public

COPY --chown=sf:sf src ./pi-agent-studio/src

COPY --chown=sf:sf skills ./pi-agent-studio/skills

COPY --chown=sf:sf bin ./pi-agent-studio/bin

RUN cd pi-agent-studio && npm run build

ENV PI_STUDIO_APP_DIR=/app
ENV PI_STUDIO_SERVE=dist

EXPOSE 17000

WORKDIR /app/pi-agent-studio

CMD ["node", "bin/pi-agent-studio.mjs", "daemon"]
