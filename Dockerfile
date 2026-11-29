FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends zstd ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /home/node/.cache/agent-archive-viewer \
    && chmod 0700 /home/node/.cache/agent-archive-viewer \
    && chown -R node:node /home/node/.cache

WORKDIR /app
COPY package.json LICENSE THIRD_PARTY_NOTICES.md README.md CHANGELOG.md ./
COPY docs/USER-GUIDE.md docs/MANUAL.md ./docs/
COPY bin ./bin
COPY lib ./lib
COPY public ./public
RUN chmod -R a+rX /app && chmod a+x /app/bin/*.mjs

USER node
ENV HOST=0.0.0.0
ENV PORT=3080
EXPOSE 3080

ENTRYPOINT ["node", "/app/bin/archive-viewer.mjs"]
