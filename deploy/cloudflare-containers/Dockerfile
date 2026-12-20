# The secretary's container for Cloudflare Containers (built for linux/amd64, as Cloudflare requires).
FROM --platform=linux/amd64 node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# Claude Code from npm (the npm package installs the same native binary). The image is rebuilt to
# update it, so its self-updater is off.
ARG SECRETARY_VERSION=latest
RUN npm install -g @anthropic-ai/claude-code@latest "claude-secretary@${SECRETARY_VERSION}" \
 && npm cache clean --force
ENV DISABLE_AUTOUPDATER=1

COPY entrypoint.sh /usr/local/bin/secretary-entrypoint
RUN chmod 755 /usr/local/bin/secretary-entrypoint

USER node
WORKDIR /home/node
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/secretary-entrypoint"]
