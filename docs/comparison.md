# 镜像上传工具调研对比：oci-image-uploader vs skopeo-image-push

> 调研日期：2026-12-06
> 调研对象：
> - **oci-image-uploader**（本项目）：`D:\git-workplace\oci-image-uploader`，github.com/lsj-x/oci-image-uploader
> - **skopeo-image-push**：`D:\git-workplace\skopeo-image-push`，github.com/lsj-x/skopeo-image-push

## 1. 背景与目的

两个项目解决同一类问题：**把离线镜像包（docker save / skopeo 导出的 tar）通过 Web 页面推送到 OCI Registry（zot / Harbor / 云厂商）**。但架构路线完全不同：一个是"浏览器直推"，一个是"服务端代推"。本文从架构、功能、性能、可靠性、安全、部署、维护成本等维度做系统对比，给出选型建议。

## 2. 项目概览

| | **oci-image-uploader** | **skopeo-image-push** |
|---|---|---|
| 定位 | 浏览器直推：纯前端，无后端，浏览器自己实现 OCI 推送协议 | 服务端代推：Go 后端收文件，容器内调 `skopeo copy` 推送 |
| 技术栈 | Vue 3 + Vite，手写 OCI 客户端（JS） | Go (gin) + 原生 JS 前端 + skopeo v1.25 |
| 代码规模 | 核心 ~4600 行（ociClient.js 2490 行 + 2 个 Worker + 2 个页面组件） | 核心 ~2000 行（public.go 776 行 + index.html 1261 行） |
| 提交数 | 40 | 23 |
| 部署形态 | nginx 静态容器，零运行时依赖 | alpine + skopeo 容器，单二进制 |

## 3. 架构对比（核心差异）

### 3.1 数据路径

```
oci-image-uploader:
  浏览器 ──────────────────────→ Registry
  （一跳；文件不落任何服务器，浏览器即推送器）

skopeo-image-push:
  浏览器 ──5MB 分片──→ 服务器磁盘(/app/uploads) ──skopeo copy──→ Registry
  （两跳；文件先完整落服务器磁盘，服务器即推送器）
```

这是所有其他差异的根源：

- **oci-image-uploader**：文件从不出本机（除发往 registry 的字节），零服务器依赖；但执行环境是浏览器——受浏览器内存上限、页面存活、浏览器网络栈约束。
- **skopeo-image-push**：浏览器只负责把文件完整传到服务器（单流 5MB 分片），之后 skopeo 在服务端执行——浏览器内存/稳定性问题彻底消失；代价是服务器磁盘要放得下整个文件，且"浏览器→服务器"这一段是串行瓶颈。

### 3.2 推送执行方式

| | oci-image-uploader | skopeo-image-push |
|---|---|---|
| 协议实现 | 手写：tar 解析、HEAD 去重、mount、POST/PUT/PATCH 分块上传、digest 校验 | 复用 skopeo（成熟开源实现） |
| 压缩 | 浏览器内多核 gzip（Web Worker 池） | skopeo 内部处理 |
| 并发 | 多层并行压缩 + 并行上传（核数/并行度可调） | 全局互斥锁，一次只能推一个 |
| 进度 | 每层独立进度条（digest/百分比/状态/速率/ETA） | skopeo 日志行（WebSocket 终端实时滚动），无每层结构化进度 |

## 4. 功能对比

| 维度 | oci-image-uploader | skopeo-image-push |
|---|---|---|
| 文件格式 | `.tar` + **`.tar.gz`（流式解压，边解边传）** | 仅 `.tar`（skopeo docker-archive 不支持压缩包，代码无 gzip 处理） |
| 镜像格式 | docker-archive + OCI layout | docker-archive + OCI |
| 大文件处理 | 双路径自适应（2GB 阈值）：≤2GB 层缓冲→Worker 池并行 gzip→并行上传；>2GB 层串行流式（边解压边压缩边传，内存恒定） | 无浏览器内存问题；但整个文件必须先完整传到服务器磁盘 |
| 取消 | **一键秒停**（含串行大层流式中途，实测 53ms） | 上传阶段可暂停/取消（分片续传）；**推送阶段（skopeo 执行中）不可取消** |
| 断点/容错 | 层失败重试 3 次（指数退避）；PATCH 416 自动重建 upload session | 上传分片断点续传（服务器 `.parts` 目录）；推送失败靠 skopeo 自身 |
| 去重/复用 | HEAD 探测已存在层（显示 "Layer already exists"）+ 跨仓库 mount 零传输 | skopeo 自带 blob 去重/mount |
| 镜像管理 | 列表/筛选/详情/改 Tag/删 Tag/删镜像（手写 registry API） | list-tags / inspect / **copy（registry→registry 跨仓库迁移，`--all` 多架构）** / delete |
| 同名冲突 | —（目标 tag 覆盖由 registry 语义决定） | 三选一：覆盖/改名/取消 |
| 凭据 | 匿名 / Basic / Bearer，只在浏览器内存 | 账号密码作为 skopeo 命令行参数传递 |
| TLS | 跟随浏览器 | 可勾选跳过 SSL 校验 |
| 部署 | nginx 静态容器 | docker / compose / **k8s** 一键脚本 |

## 5. 关键维度深入分析

### 5.1 大文件能力

- **oci-image-uploader**：设计上全程不把整个 tar 载入内存（64MB 分块读取、零拷贝、双路径自适应）。实测 6GB/17 层合成镜像 1m49s 传完。但执行环境是浏览器：渲染进程内存有天花板（实测一次性分配 6.6GB ArrayBuffer 直接 RangeError；真实 6.6GB 文件分段 fetch 注入在 ~4.1GB 处失败）。正常文件选择器路径（File 对象由浏览器内存映射）不受此限，但并行层阶段堆峰值可达 ~2.3GB（16 个 180MB 层并发缓冲），伴随一次 ~3.9s GC 长任务。
- **skopeo-image-push**：推送侧无浏览器限制，任意大小都行；但"浏览器→服务器"上传是单流 5MB 分片，6.6GB 文件需要完整落盘（磁盘 = 文件大小）+ 一段串行上传时间。

### 5.2 格式支持

- **oci-image-uploader** 支持 `.tar.gz` 流式解压，直接对接 `docker save | gzip` 产出的离线包（如 `npu-0.26.tar.gz`）。
- **skopeo-image-push** 只收 `.tar`，`.tar.gz` 需先手动解压。这是两者最实际的功能差异之一。

### 5.3 进度与可控性

- **oci-image-uploader**：每层独立进度条 + 速率/ETA + 并行/边解压边传标注；取消一键秒停（实测 53ms，0 长任务）。
- **skopeo-image-push**：只有 skopeo 日志终端（彩色标签、自动滚底、密码脱敏、下载/清空）；推送一旦开始不可取消，只能等它跑完或失败。

### 5.4 镜像管理

- **oci-image-uploader**：面向"上传后的日常运维"——列表/筛选/详情/改 Tag/删 Tag/删镜像。
- **skopeo-image-push**：面向"仓库间操作"——多一个 **registry→registry 跨仓库迁移**（`skopeo copy --all`，支持多架构整体搬移），这是 oci-image-uploader 没有的能力。

### 5.5 安全

- **oci-image-uploader**：凭据只在浏览器内存，只发给目标 registry，不经过任何中间服务器。
- **skopeo-image-push**：密码作为 skopeo 命令行参数传递（容器内 `/proc` 可见，日志侧已做脱敏）；WebSocket `CheckOrigin` 放行所有来源；上传目录为容器内普通目录。

### 5.6 维护成本

- **oci-image-uploader**：手写协议维护面大（2490 行核心，416 会话失效、背压、abort 竞速等边界均靠实测兜住）；但无服务端依赖，升级即重新构建静态产物。
- **skopeo-image-push**：薄封装，核心逻辑靠 skopeo 成熟度兜底，自定义代码少；升级 skopeo 即获得其 bugfix/新特性。

## 6. 实测数据（oci-image-uploader，2026-12-06）

| 场景 | 结果 |
|---|---|
| 合成镜像 6.2MB 压缩 / 5.96GB 解压 / 17 层，完整上传 | 17/17 层 Pushed，1m49s，0 失败 |
| 取消（3.1GB 串行大层流式中途点取消） | 取消→按钮恢复 **53ms**，0 长任务，峰值堆 341MB |
| 2GB 阈值边界（1.5GB + 2.5GB 两层） | 1.5GB 层走并行路径，2.5GB 层走串行流式，行为正确 |
| 并行层阶段内存 | 堆峰值 ~2.3GB，一次 ~3.9s GC 长任务（一次性，上传仍成功） |
| 真实文件 6.6GB 浏览器注入 | 分段 fetch 在 ~4.1GB 处失败（浏览器渲染进程内存天花板） |

skopeo-image-push 未做同条件实测（无本地部署环境），上表仅覆盖本项目。

## 7. 各自短板

**oci-image-uploader**
1. 浏览器是执行环境：内存天花板、页面必须保持打开、网络栈受浏览器限制
2. 手写协议维护面大，边界情况依赖持续实测
3. 无 registry→registry 迁移功能；不支持多架构 `--all`

**skopeo-image-push**
1. 文件必须完整落服务器磁盘（大镜像 = 大磁盘占用 + 串行上传时间）
2. 不支持 `.tar.gz`
3. 推送阶段不可取消、无每层进度、一次只能推一个
4. 密码走命令行参数，容器内可见

## 8. 选型建议

**两者互补，不是替代关系。**

| 场景 | 推荐 |
|---|---|
| 没有/不想用服务器，文件不落盘 | oci-image-uploader |
| 离线包是 `.tar.gz` | oci-image-uploader（skopeo 侧需先解压） |
| 要每层进度、秒停取消 | oci-image-uploader |
| 镜像大到浏览器环境吃紧（多 GB 级、层多且大） | skopeo-image-push |
| 跨 registry 迁移（尤其多架构 `--all`） | skopeo-image-push |
| 需要 k8s 部署 | skopeo-image-push（本项目只有静态容器） |
| 想少维护代码、依赖成熟工具 | skopeo-image-push |

以当前工作流（`.tar.gz` 离线包 + 浏览器直传 zot + 细粒度进度/取消）衡量，**oci-image-uploader 更贴合**；skopeo-image-push 的增量价值集中在"跨仓库迁移"和"服务器代推"两个本项目未覆盖的场景。

## 9. 结论

- 架构上：一跳直推（零服务器、细粒度可控）vs 两跳代推（skopeo 兜底、无浏览器限制），取舍清晰。
- 功能上：`.tar.gz` 支持、每层进度、秒停取消、并行压缩是 oci-image-uploader 的独有优势；跨仓库迁移（`--all`）、k8s 部署、推送侧无浏览器限制是 skopeo-image-push 的独有优势。
- 建议：保留两个项目各自定位；若后续要合并能力，优先级最高的是给 oci-image-uploader 补"跨仓库迁移"入口，或给 skopeo-image-push 补 `.tar.gz` 预解压（服务器侧 `gunzip` 流式管道，改动小）。
