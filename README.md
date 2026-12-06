# oci-image-uploader

纯前端（浏览器）直传 Docker / OCI 镜像到 OCI Registry（如 zot、Harbor），无需后端。

## 特性
- **选文件即预览**：头部探测（probe），选 .tar 后自动显示层数、格式、是否需压缩、预估上传时间
- **后台扫描不卡页面**：元数据扫描在 Web Worker 后台跑，主线程零阻塞，大镜像（10GB+）扫描时页面仍可滑动
- **双路径自适应（2GB 阈值）**：单层 ≤2GB 走并行（缓冲→Worker 池多核 gzip→并行上传）；>2GB 走串行流式（边解压边压缩边传，内存恒定），按层大小自动选路径
- **双参数分离**：压缩核数（CPU，Web Worker 多核 gzip+SHA256）与上传并行度（网络）独立配置，默认 2 核 / 4 并行
- **流式分块上传 + 大镜像内存优化**：主线程按 64MB 分块读取、零拷贝，避免全量载入内存；并行层用流式压缩 Worker（逐块喂 + 背压），主线程峰值仅单块
- **断点续传 / 去重**：registry 侧 HEAD 去重已存在层（显示 "Layer already exists"），重传自动跳过；单层失败重试 3 次（指数退避）；PATCH 416（会话失效）自动重建 upload session 重传
- **取消秒停**：点"取消上传"立即中断所有在途压缩/上传（串行大层路径与 abort 竞速），按钮即时恢复
- **docker push 式每层进度**：每层独立进度条（digest、百分比、压缩中/上传中/完成/失败/重试、并行/边解压边传标注）
- **健壮性**：项目名/镜像名/Tag 合法性校验；鉴权缺失提示；网络中断/关页面时 AbortController 优雅中止，并弹浏览器确认框

## 快速开始
```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # 产出 dist/
```

## 使用
1. 选择 `.tar`（docker save / ctr export / nerdctl save / OCI layout）
2. 填项目名、镜像名、Tag、鉴权（匿名 / Basic / Bearer）
3. 调整压缩核数与上传并行度，查看预估时间
4. 点击“开始上传”，查看每层进度与速率/ETA

## 工作原理

上传分两遍（two-pass）流式处理，全程不把整个 tar 载入内存：

**Pass 1 — 元数据扫描（后台 Worker）**
- 只读 tar 头（每个 512B）+ 按 size 跳过数据，成本 O(条目数)，100GB 档案与 100MB 一样快
- 在 Web Worker 后台跑，主线程零阻塞；解析出层清单（名称、大小、是否已 gzip）
- 识别 docker-archive（`manifest.json`）与 OCI layout（`index.json` + `oci-layout`）两种格式

**Pass 2 — 逐层流式上传**（按层大小自动选路径，阈值 2GB）

| 层类型 | 路径 | 内存占用 |
|--------|------|----------|
| docker 原始层 ≤2GB | 缓冲进内存 → Worker 池多核并行 gzip+SHA256 → 并行上传（受上传并行度限制） | 有界（在途字节上限 2GB） |
| docker 原始层 >2GB | 串行流式：边解压 → 边 gzip → 边 PATCH 上传 | 恒定（单块 + 一个上传 chunk） |
| 已 gzip 层 / OCI 层 | 串行流式 as-is（已知 digest，先 HEAD/mount 检查） | 恒定 |

- **去重**：每层先 HEAD 探测 registry，已存在则跳过（"Layer already exists"）；OCI 层支持跨仓库 mount（零传输复用）
- **digest 校验**：压缩时增量算 SHA-256（哈希丢后台 Worker，主线程不碰），上传后与 registry 校验
- **取消**：AbortController 贯穿所有 fetch 与压缩任务；串行大层主循环与 abort 竞速，点取消秒停

## 文件说明
- `src/components/ImageUpload.vue`：上传页面、预览卡片、每层进度条、输入校验、中断处理
- `src/components/ImageManagement.vue`：镜像管理页面（列表、筛选、详情、改 Tag、删 Tag、删镜像）
- `src/App.vue`：根组件，左侧导航 + 右侧内容切换
- `src/main.js`：上传页入口
- `src/main-management.js`：管理页入口
- `src/ociClient.js`：纯前端 OCI 客户端（tar 解析、双路径上传、Web Worker 多核压缩、流式分块上传、digest 校验、断点续传、取消）
- `src/scan.worker.js`：后台元数据扫描 Worker（主线程零阻塞）
- `src/hash.worker.js`：后台增量 SHA-256 Worker（主线程不碰哈希）
- `src/index.html`：上传页 HTML 入口
- `src/index-management.html`：管理页 HTML 入口

## 目录结构
```
oci-image-uploader/
├── src/                    # 前端源码
│   ├── components/         # Vue 组件
│   │   ├── ImageUpload.vue
│   │   └── ImageManagement.vue
│   ├── App.vue             # 根组件（导航 + 内容切换）
│   ├── main.js             # 上传页入口
│   ├── main-management.js  # 管理页入口
│   ├── ociClient.js        # OCI 客户端（双路径上传核心）
│   ├── scan.worker.js      # 后台元数据扫描 Worker
│   ├── hash.worker.js      # 后台增量 SHA-256 Worker
│   ├── index.html          # 上传页 HTML
│   └── index-management.html # 管理页 HTML
├── docker/                 # Docker 部署
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── nginx.conf
│   └── zot/
│       └── config.json
├── k8s/                    # Kubernetes 部署
│   ├── namespace.yaml
│   ├── zot/
│   │   ├── configmap.yaml
│   │   ├── secret.yaml
│   │   ├── pvc.yaml
│   │   ├── deployment.yaml
│   │   └── service.yaml
│   └── uploader/
│       ├── deployment.yaml
│       ├── service.yaml
│       └── ingress.yaml
├── scripts/
│   └── deploy.sh           # 一键部署脚本
├── vite.config.js          # Vite 构建配置
├── package.json
└── README.md
```

## 部署（一键）

### 方式一：Docker（单机/开发测试）

```bash
# 默认端口 8080
./deploy.sh docker

# 自定义端口
./deploy.sh docker --port 9090

# 指定镜像标签
./deploy.sh docker --tag my-registry/oci-image-uploader:v1.0

# 构建并运行后，访问：http://localhost:8080/
```

### 方式一（补充）：Docker Compose（前端 + zot Registry 一键启动）

本项目为纯前端，需要一个 OCI Registry 做镜像存储后端。推荐使用 Docker Compose 一次性启动 **前端 + zot Registry**：

```bash
# 在项目根目录执行
docker compose up -d

# 访问地址：http://localhost:8080/
```

**默认鉴权账号：**
- 用户名：`admin`
- 密码：`admin123`

> ⚠️ 首次启动请在管理页填写鉴权（Basic）：用户名 `admin`，密码 `admin123`。
>
> **修改默认密码：** 编辑 `docker-compose.yml` 中 zot 服务的 `command` 行，将 `admin123` 改为你的密码，然后重新 `docker compose up -d` 即可。或者直接修改容器内 `/etc/zot/htpasswd` 文件。

```
# docker-compose.yml 中 zot 服务示例：
zot:
  entrypoint: ["/bin/sh", "-c"]
  command: >
    echo 'admin:$(openssl passwd -6 <你的新密码>)' > /etc/zot/htpasswd &&
    exec zot-server serve --config /etc/zot/config.json
```

### 方式二：Kubernetes（生产/测试集群）

K8s 部署包含 **前端 + zot Registry** 两个组件，一键部署：

```bash
# 默认部署到 default 命名空间
./deploy.sh k8s

# 自定义命名空间和镜像
./deploy.sh k8s --namespace prod --tag registry.example.com/oci-image-uploader:v1.0

# 自定义 zot 鉴权密码
./deploy.sh k8s --zot-user admin --zot-pass mysecret

# 访问方式：
#   NodePort: http://<节点IP>:30080/
#   或者端口转发: kubectl port-forward -n default svc/oci-image-uploader 8080:80
#     然后访问: http://localhost:8080/
```

**默认鉴权账号：**
- 用户名：`admin`
- 密码：`admin123`

> ⚠️ 首次启动请在管理页填写鉴权（Basic）：用户名 `admin`，密码 `admin123`。
>
> **修改默认密码：** 使用 `--zot-pass` 参数指定新密码，或编辑 `k8s/zot/secret.yaml` 后重新 `kubectl apply`。

**K8s 资源文件位于 `k8s/` 目录：**
- `namespace.yaml`：命名空间
- `zot/configmap.yaml`：zot 配置
- `zot/secret.yaml`：zot 鉴权密码（htpasswd）
- `zot/pvc.yaml`：zot 数据持久化卷
- `zot/deployment.yaml`：zot Deployment
- `zot/service.yaml`：zot Service（ClusterIP）
- `uploader/deployment.yaml`：前端 Deployment
- `uploader/service.yaml`：前端 Service（NodePort 30080）
- `uploader/ingress.yaml`：前端 Ingress（可选，需自行修改域名）

### 构建产物

本项目为纯前端静态应用，构建后只需任意 Web 服务器（Nginx、Caddy 等）托管 `dist/` 目录即可：

```bash
npm install
npm run build   # 产出 dist/
# 将 dist/ 内容部署到 Web 服务器根目录
```

## License
MIT
