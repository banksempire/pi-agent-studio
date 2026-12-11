FROM base AS pas-base

USER root

RUN mkdir -p \
        /home/user/.config/pi-agent-studio \
        /home/user/.local/share/pi-agent-studio \
        /home/user/.local/state/pi-agent-studio \
        /home/user/.cache/pi-agent-studio && \
    chown -R user:user /home/user/.config /home/user/.local /home/user/.cache/pi-agent-studio

USER user

FROM devbase AS dev

USER root

RUN mkdir -p \
        /home/user/.config/pi-agent-studio \
        /home/user/.local/share/pi-agent-studio \
        /home/user/.local/state/pi-agent-studio \
        /home/user/.cache/pi-agent-studio && \
    chown -R user:user /home/user/.config /home/user/.local /home/user/.cache/pi-agent-studio

USER user

FROM pas-base AS deploy

USER root

RUN mkdir -p /app && chown -R user:user /app

USER user

WORKDIR /app

COPY --from=sf --chown=user:user package.json package-lock.json ./StudioFramework/

RUN cd StudioFramework && npm ci --no-audit --no-fund

COPY --chown=user:user package.json package-lock.json ./pi-agent-studio/

RUN cd pi-agent-studio && npm ci --no-audit --no-fund

COPY --from=sf --chown=user:user src ./StudioFramework/src

COPY --chown=user:user tsconfig.json index.html vite.config.ts AGENTS.md ./pi-agent-studio/

COPY --chown=user:user public ./pi-agent-studio/public

COPY --chown=user:user src ./pi-agent-studio/src

COPY --chown=user:user skills ./pi-agent-studio/skills

COPY --chown=user:user bin ./pi-agent-studio/bin

RUN cd pi-agent-studio && npm run build

ENV PI_STUDIO_APP_DIR=/app
ENV PI_STUDIO_SERVE=dist

EXPOSE 17000

WORKDIR /app/pi-agent-studio

CMD ["node", "bin/pi-agent-studio.mjs", "daemon"]
