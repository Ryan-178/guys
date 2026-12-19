# Guys 官方镜像
#
# 三阶段：装依赖 → 构建 → 只带运行时产物的小镜像。
# 基础镜像固定 alpine，因为沙箱在容器里做不了 namespace（容器内不允许再 unshare），
# 容器模式下沙箱自动降级到 process 档并在 /api/health 里如实报告，绝不假装有硬隔离。
#
#   构建：docker build -t guys:latest .
#   运行：docker run -p 127.0.0.1:8787:8787 -v guys-data:/data -e GUYS_AUTH_TOKEN=xxx guys:latest
#
# 想拿 namespace 硬隔离就别用镜像，直接在宿主机 `npx guys serve`。

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN corepack enable && pnpm build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    GUYS_HOST=0.0.0.0 \
    GUYS_PORT=8787 \
    GUYS_DATA_DIR=/data

# git：仓库挂载与工作区版本要它；tini：PID 1 收信号，不然 Ctrl-C 杀不掉子进程
RUN apk add --no-cache git tini \
    && addgroup -S guys && adduser -S -G guys guys \
    && mkdir -p /data && chown guys:guys /data

COPY --from=build /app/dist ./dist
COPY --from=build /app/web ./web
COPY --from=build /app/assets ./assets
COPY --from=build /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules

USER guys
VOLUME ["/data"]
EXPOSE 8787

# 绑 0.0.0.0 时必须给令牌，否则进程会拒绝启动——这是故意的，不是 bug
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.GUYS_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/index.js", "serve"]
