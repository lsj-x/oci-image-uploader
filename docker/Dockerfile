# ==============================================================================
# oci-image-uploader — 多阶段构建
#   stage 1 (builder): Node.js 编译前端静态资源
#   stage 2 (runtime): Nginx 托管静态文件，体积更小、启动更快
# ==============================================================================

# ---------- build ----------
FROM node:20-alpine AS builder
WORKDIR /app

# 先缓存依赖层
COPY package.json package-lock.json* ./
RUN npm install --production=false

# 编译前端
COPY . .
RUN npm run build

# ---------- runtime ----------
FROM nginx:alpine AS runtime

# 自定义 Nginx 配置（SPA 回退 + 静态资源缓存）
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf

# 拷贝编译产物
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80

# 健康检查
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:80/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
