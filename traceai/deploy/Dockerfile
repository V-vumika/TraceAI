FROM node:22-bookworm AS workspace
WORKDIR /workspace
RUN corepack enable && chown node:node /workspace
USER node
COPY --chown=node:node . .
RUN pnpm install --frozen-lockfile
ENV NODE_ENV=production

FROM workspace AS frontend
ARG NEXT_PUBLIC_API_URL
RUN test -n "$NEXT_PUBLIC_API_URL" && pnpm --filter @traceai/web build
WORKDIR /workspace/apps/web
CMD ["pnpm", "start", "--hostname", "0.0.0.0"]
