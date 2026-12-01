# syntax=docker/dockerfile:1
# 多阶段构建：只在产物镜像里留下「跑起来需要的东西」。
#
# 三个阶段的分工不能合并：
#   deps    —— 只装依赖，这一层的缓存最值钱（依赖没变就不会重装）
#   build   —— 跑 nuxt build，产物是 .output（自包含，含服务端代码与静态资源）
#   runtime —— 只拷 .output，最终镜像里没有源码、没有 node_modules、没有构建工具
#
# 最终镜像大约 200MB 上下（Node 基础镜像占大头）。把 deps/build 合并进去会到 1GB 以上，
# 而多出来的东西对运行毫无帮助，只增加攻击面。

# ---------------------------------------------------------------------------
# deps：依赖层
# ---------------------------------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app

# 先只拷清单文件：源码变了也不会让这一层失效。
# 一并拷工作区与 npmrc 配置：镜像里的安装行为必须与本地逐条一致，
# 否则会出现「本地装得上、镜像里 peer 依赖报错」这类只在 CI 暴露的问题。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# pnpm 场景下这条命令自带 `corepack enable` —— alpine 基础镜像不自带 pnpm。
# corepack 会挑一个当前稳定的 pnpm；要钉死版本就在 package.json 里加 packageManager 字段。
#
# 挂一个 pnpm store 缓存：改一个依赖就会让「依赖层」失效、整层重装，
# 没有缓存时每次都要重新下载几百 MB（在学校/公司网络里能拖几分钟）。
# `--prefer-offline` 让 pnpm 优先用本地 store，缺的才去网上取；
# 锁文件里的 integrity 仍会校验，不会装到版本不对的包。
# 需要 BuildKit（Docker 23+ 默认开启，compose build 走的也是它）。
# 万一报「the --mount option requires BuildKit」：升级 Docker，或把上面那行
# 的 `--mount=... \` 去掉改回普通 RUN —— 只是失去缓存，构建仍能完成。
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    corepack enable && pnpm install --frozen-lockfile --prefer-offline

# ---------------------------------------------------------------------------
# build：构建层
#
# 必须 FROM deps，不能另起一个 node:22-alpine 再只拷 node_modules：
# pnpm 是 corepack 在 deps 层里生成的 shim（/usr/local/bin/pnpm），
# 换个基础镜像就丢了这个 shim，`RUN pnpm build` 会直接 exit 127。
# 继承 deps 也让依赖层缓存原样复用，不必重复下载 pnpm。
# ---------------------------------------------------------------------------
FROM deps AS build
WORKDIR /app

# 构建期的堆上限：内存尖峰集中在「打 client bundle」和「nitro 打包」两步。
#
# 不写这一条时，Node 按机器的物理内存自己算默认上限（通常是内存的一半），
# 在 2~4G 的测试机上很容易先撞上限：症状是构建卡很久、进度几乎不动，最后
# `pnpm build` 报 exit 1，日志上方躺着 `JavaScript heap out of memory`。
# 那 40 多分钟基本都耗在 GC 上，不是在编译。
#
# ⚠️ 这个值**不是越大越好**：堆上限超过机器内存时，Node 会认为「还有很多余量」，
# 继续往里塞对象，于是进程被换页到 swap —— 表现就是内存打满、CPU 也被
# kswapd 和 GC 一起打满，构建时间反而从几分钟变成几十分钟。
# 经验值：`NODE_MAX_OLD_SPACE` ≈ 物理内存的 60%，且**必须**留够给 MySQL 和系统。
#
# 用 build arg 按机器内存调，不必改文件：
#   2G 机器（同时跑 MySQL）：1536，并加 2G swap
#   4G 机器            ：2048~2560
#   8G 以上            ：4096
# 机器实在太小就在本地/CI 构建好再把镜像传上来 —— 见 docs/部署指南.md 7.3。
ARG NODE_MAX_OLD_SPACE=3072
ENV NODE_OPTIONS="--max-old-space-size=${NODE_MAX_OLD_SPACE}"
# 构建期不做匿名上报，省掉一次失败的网络等待。
ENV NUXT_TELEMETRY_DISABLED=1

# 构建期开关，默认值就是「最省资源」的那一档（详见 nuxt.config.ts 的注释）：
#   NUXT_COMPRESS_BROTLI：额外产一份 .br（Nitro 用 q11 压，很费 CPU），默认关
#   NUXT_NITRO_MINIFY   ：压服务端 bundle，默认开；置 0 可换成「产物大一点但更快」
ARG NUXT_COMPRESS_BROTLI=0
ARG NUXT_NITRO_MINIFY=1
ENV NUXT_COMPRESS_BROTLI=${NUXT_COMPRESS_BROTLI}
ENV NUXT_NITRO_MINIFY=${NUXT_NITRO_MINIFY}

COPY . .
RUN pnpm build

# ---------------------------------------------------------------------------
# runtime：产物层
# ---------------------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV NITRO_PORT=3000
ENV NITRO_HOST=0.0.0.0

# 运行时上传目录（站点 logo、公告配图，见 server/utils/site-assets.ts）。
# 必须先建好并交给 node 用户：compose 把命名卷挂到这个路径，卷首次创建时继承镜像里
# 这个目录的属主 —— 不建的话挂载点是 root:root，以 node 运行的进程上传时直接 EACCES。
RUN mkdir -p /app/data/uploads && chown -R node:node /app/data

# 用 node 用户（镜像自带，uid 1000）而不是 root：
# 容器内进程逃逸时，非 root 能少走很多路。
USER node

COPY --from=build --chown=node:node /app/.output ./.output

EXPOSE 3000

# 打的是 /api/health 而不是首页：首页要渲染组件树，健康检查只该回答「进程还在吗」。
# 连不上、或状态码不是 200，容器就会被编排系统重启。
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", ".output/server/index.mjs"]
