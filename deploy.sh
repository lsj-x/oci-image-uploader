#!/usr/bin/env bash
###############################################################################
# oci-image-uploader 一键部署脚本
#   支持两种模式：
#     docker  — 本地 Docker 构建 + 运行（适合开发/单机测试）
#     k8s     — 部署到 Kubernetes 集群（适合生产/测试集群）
#
# 用法示例：
#   ./deploy.sh docker              # 默认端口 8080
#   ./deploy.sh docker --port 9090  # 自定义宿主机端口
#   ./deploy.sh k8s                 # 部署到 K8s（需 kubectl 且集群就绪）
#   ./deploy.sh k8s --namespace my-ns --tag my-registry/oci-image-uploader:v1
###############################################################################
set -euo pipefail

# ------------------- 默认配置 -------------------
MODE="${MODE:-docker}"            # docker | k8s
PORT="${PORT:-8080}"
NAMESPACE="${NAMESPACE:-default}"
IMAGE_TAG="${IMAGE_TAG:-oci-image-uploader:latest}"
REGISTRY="${REGISTRY:-}"          # 如 registry.example.com/myproj
BUILD_CONTEXT="."
DOCKERFILE="Dockerfile"
K8S_DIR="k8s"

# ------------------- 工具函数 -------------------
log_info()  { echo -e "\033[32m[INFO]\033[0m $*"; }
log_warn()  { echo -e "\033[33m[WARN]\0330m $*"; }
log_error() { echo -e "\033[31m[ERROR]\033[0m $*"; exit 1; }

usage() {
  cat <<EOF
用法: $0 [docker|k8s] [选项]

模式:
  docker  本地 Docker 构建并运行（默认）
  k8s     部署到 Kubernetes 集群

通用选项:
  --port N            宿主机端口（docker 模式，默认 8080）
  --namespace NS      K8s 命名空间（k8s 模式，默认 default）
  --tag TAG           镜像标签（默认 oci-image-uploader:latest）
  --registry REG      镜像仓库前缀，如 registry.example.com/myproj
  -h, --help          显示此帮助

示例:
  $0 docker --port 9090
  $0 k8s --namespace prod --tag registry.example.com/oci-image-uploader:v1.0
EOF
  exit 0
}

# ------------------- 参数解析 -------------------
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    docker|k8s) MODE="$1"; shift ;;
    --port)     PORT="$2"; shift 2 ;;
    --namespace) NAMESPACE="$2"; shift 2 ;;
    --tag)      IMAGE_TAG="$2"; shift 2 ;;
    --registry) REGISTRY="$2"; shift 2 ;;
    -h|--help)  usage ;;
    *)          POSITIONAL+=("$1"); shift ;;
  esac
done
set -- "${POSITIONAL[@]}"

# 如果指定了 registry，前缀到镜像标签
if [[ -n "${REGISTRY}" ]]; then
  IMAGE_TAG="${REGISTRY}/${IMAGE_TAG}"
fi

# ------------------- Docker 模式 -------------------
deploy_docker() {
  log_info "=== Docker 模式部署 oci-image-uploader ==="
  log_info "构建镜像: ${IMAGE_TAG}"

  if ! command -v docker &>/dev/null; then
    log_error "未安装 Docker，请先安装 Docker"
  fi

  # 构建镜像
  docker build \
    --build-arg BUILDKIT_INLINE_CACHE=1 \
    -t "${IMAGE_TAG}" \
    -f "${DOCKERFILE}" \
    "${BUILD_CONTEXT}"

  log_info "镜像构建完成: ${IMAGE_TAG}"

  # 停止并删除已存在的同名容器（如果有）
  if docker ps -a --format '{{.Names}}' | grep -q "^oci-image-uploader$"; then
    log_warn "检测到已存在的容器 oci-image-uploader，将停止并重建"
    docker stop oci-image-uploader >/dev/null 2>&1 || true
    docker rm oci-image-uploader >/dev/null 2>&1 || true
  fi

  # 运行容器
  docker run -d \
    --name oci-image-uploader \
    --restart unless-stopped \
    -p "${PORT}:80" \
    "${IMAGE_TAG}"

  log_info "========================================================"
  log_info "部署完成！"
  log_info "访问地址: http://localhost:${PORT}/"
  log_info "镜像标签: ${IMAGE_TAG}"
  log_info "查看日志: docker logs -f oci-image-uploader"
  log_info "停止容器: docker stop oci-image-uploader"
  log_info "========================================================"
}

# ------------------- K8s 模式 -------------------
deploy_k8s() {
  log_info "=== Kubernetes 模式部署 oci-image-uploader ==="

  if ! command -v kubectl &>/dev/null; then
    log_error "未安装 kubectl，请先安装 kubectl"
  fi

  if ! kubectl cluster-info &>/dev/null; then
    log_error "无法连接到 Kubernetes 集群，请检查 kubeconfig"
  fi

  # 确定最终镜像标签（用于 k8s 资源文件替换）
  FINAL_TAG="${IMAGE_TAG}"

  # 创建命名空间
  log_info "创建命名空间: ${NAMESPACE}"
  kubectl create namespace "${NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -

  # 部署资源（按顺序：ns -> deployment -> service -> ingress）
  log_info "应用 K8s 资源到命名空间: ${NAMESPACE}"
  kubectl apply -f "${K8S_DIR}/namespace.yaml" -n "${NAMESPACE}"

  # 替换 deployment 中的镜像标签
  sed "s#image: oci-image-uploader:latest#image: ${FINAL_TAG}#g" \
    "${K8S_DIR}/deployment.yaml" | kubectl apply -n "${NAMESPACE}" -f -

  kubectl apply -f "${K8S_DIR}/service.yaml" -n "${NAMESPACE}"

  # Ingress 可选：如果文件存在且未被注释则应用
  if [[ -f "${K8S_DIR}/ingress.yaml" ]]; then
    log_info "部署 Ingress（如需域名，请先编辑 k8s/ingress.yaml）"
    kubectl apply -f "${K8S_DIR}/ingress.yaml" -n "${NAMESPACE}" || \
      log_warn "Ingress 应用失败，请检查域名或 Ingress Controller 是否可用"
  fi

  # 等待 Pod 就绪
  log_info "等待 Pod 就绪..."
  kubectl rollout status deployment/oci-image-uploader -n "${NAMESPACE}" --timeout=120s

  # 获取访问方式
  log_info "========================================================"
  log_info "部署完成！"
  log_info "命名空间: ${NAMESPACE}"
  log_info "镜像标签: ${FINAL_TAG}"
  log_info ""
  log_info "访问方式:"
  log_info "  1. NodePort: http://<节点IP>:30080/"
  log_info "  2. Port-Forward: kubectl port-forward -n ${NAMESPACE} svc/oci-image-uploader 8080:80"
  log_info "     然后访问: http://localhost:8080/"
  log_info ""
  log_info "查看 Pod: kubectl get pods -n ${NAMESPACE} -l app=oci-image-uploader"
  log_info "查看日志: kubectl logs -f -n ${NAMESPACE} deployment/oci-image-uploader"
  log_info "========================================================"
}

# ------------------- 入口 -------------------
case "${MODE}" in
  docker)
    deploy_docker
    ;;
  k8s)
    deploy_k8s
    ;;
  *)
    log_error "未知模式: ${MODE}，支持 docker 或 k8s"
    usage
    ;;
esac
