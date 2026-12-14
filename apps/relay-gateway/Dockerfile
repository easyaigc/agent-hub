FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.19.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tooling ./tooling
COPY packages/protocol ./packages/protocol
COPY packages/service-runtime ./packages/service-runtime
COPY apps/relay-gateway ./apps/relay-gateway
RUN pnpm install --frozen-lockfile --filter @codex-manage/relay-gateway...
RUN pnpm --filter @codex-manage/relay-gateway... build
RUN pnpm --filter @codex-manage/relay-gateway deploy --prod /out

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV RELAY_BIND=0.0.0.0
ENV RELAY_PORT=8790
COPY --from=build /out ./
USER node
EXPOSE 8790/tcp
EXPOSE 3478/udp
CMD ["node", "dist/index.js"]
