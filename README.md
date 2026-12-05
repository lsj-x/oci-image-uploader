# oci-image-uploader

纯前端（浏览器）直传 Docker / OCI 镜像到 OCI Registry（如 zot、Harbor），无需后端。

## 特性
- **选文件即预览**：头部探测（probe），选 .tar 后自动显示层数、格式、是否需压缩、预估上传时间
- **双参数分离**：压缩核数（CPU，Web Worker 多核 gzip+SHA256）与上传并行度（网络）独立配置，默认 2 核 / 4 并行
- **流式分块上传 + 大镜像内存优化**：主线程按 64MB 分块读取，避免全量载入内存
- **断点续传 / 去重**：registry 侧 HEAD 去重已存在层，重传自动跳过；单层失败重试 3 次（指数退避）
- **docker push 式每层进度**：每层独立进度条（digest、百分比、压缩中/上传中/完成/失败/重试）
- **健壮性**：项目名/镜像名/Tag 合法性校验；鉴权缺失提示；网络中断/关页面时 AbortController 优雅中止，并弹浏览器确认框

## 快速开始
```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # 产出 dist/
```

## 使用
1. 选择 `.tar`（docker save / ctr export / OCI layout）
2. 填项目名、镜像名、Tag、鉴权（匿名 / Basic / Bearer）
3. 调整压缩核数与上传并行度，查看预估时间
4. 点击“开始上传”，查看每层进度与速率/ETA

## 文件说明
- `ImageUpload.vue`：上传页面、预览卡片、每层进度条、输入校验、中断处理
- `ociClient.js`：纯前端 OCI 客户端（tar 解析、Web Worker 多核压缩、流式分块上传、digest 校验、断点续传）

## License
MIT
