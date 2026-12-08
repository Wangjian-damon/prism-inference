#!/usr/bin/env bash
set -euo pipefail

# 一键部署到 Google Cloud Run NVIDIA L4 (24GB VRAM · 按秒计费 · 闲置缩容至 0 · 自动 HTTPS)
#
# 使用前准备：
#   1. 安装并登录 gcloud CLI：gcloud auth login
#   2. 确保 GCP 项目已关联付费结算账户（Google AI Ultra 开发者月度额度 / 新号 $300 试用金可按账户政策抵扣）
#   3. 执行示例（推荐生产用 Secret Manager 传入 PRISM_SECRET_NAME，也可临时直接传 PRISM_API_KEYS）：
#      GCP_PROJECT=your-project-id \
#      PRISM_API_KEYS="prism_live_$(openssl rand -hex 24)" \
#      ./deploy/deploy-cloudrun.sh
#
#   或使用 Secret Manager（更安全，避免密钥出现在命令行历史与修订版明文变量中）：
#      GCP_PROJECT=your-project-id \
#      PRISM_SECRET_NAME=prism-api-keys \
#      ./deploy/deploy-cloudrun.sh

GCP_PROJECT="${GCP_PROJECT:?请设置环境变量 GCP_PROJECT}"
GCP_REGION="${GCP_REGION:-asia-southeast1}" # 新加坡节点（支持 NVIDIA L4，对亚太相对低延迟；可选 us-central1 / europe-west4）
SERVICE_NAME="${SERVICE_NAME:-prism-inference}"
AR_REPO="${AR_REPO:-prism-inference}"
IMAGE_URI="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT}/${AR_REPO}/${SERVICE_NAME}:latest"
PRISM_CORS_ORIGIN="${PRISM_CORS_ORIGIN:-*}"
PRISM_SECRET_NAME="${PRISM_SECRET_NAME:-}"
PRISM_API_KEYS="${PRISM_API_KEYS:-}"

if [ -z "${PRISM_SECRET_NAME}" ] && [ -z "${PRISM_API_KEYS}" ]; then
  echo "错误：请设置 PRISM_SECRET_NAME（推荐，Secret Manager 密钥名）或 PRISM_API_KEYS" >&2
  exit 1
fi

echo "▶ [1/4] 启用 Cloud Run、Cloud Build 与 Artifact Registry API..."
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  --project "${GCP_PROJECT}"

echo "▶ [2/4] 确保 Artifact Registry Docker 仓库 (${AR_REPO}) 存在..."
if ! gcloud artifacts repositories describe "${AR_REPO}" \
  --project "${GCP_PROJECT}" \
  --location "${GCP_REGION}" >/dev/null 2>&1; then
  gcloud artifacts repositories create "${AR_REPO}" \
    --project "${GCP_PROJECT}" \
    --location "${GCP_REGION}" \
    --repository-format docker \
    --description "Prism Inference container images"
fi

echo "▶ [3/4] 云端构建 NVIDIA L4 一体化镜像（内含预下载 FunASR SeACo 模型）..."
gcloud builds submit \
  --project "${GCP_PROJECT}" \
  --region "${GCP_REGION}" \
  --config - \
  . <<EOF
steps:
  - name: 'gcr.io/cloud-builders/docker'
    args: ['build', '-f', 'deploy/Dockerfile.cloudrun-gpu', '-t', '${IMAGE_URI}', '.']
images:
  - '${IMAGE_URI}'
timeout: '1800s'
EOF

echo "▶ [4/4] 部署至 Cloud Run GPU (NVIDIA L4 24GB · 闲置缩容至 0 · /v1/ready 启动探针)..."
DEPLOY_ARGS=(
  run deploy "${SERVICE_NAME}"
  --project "${GCP_PROJECT}"
  --region "${GCP_REGION}"
  --image "${IMAGE_URI}"
  --gpu 1
  --gpu-type nvidia-l4
  --cpu 4
  --memory 16Gi
  --concurrency 8
  --min-instances 0
  --max-instances 3
  --no-cpu-throttling
  --timeout 120
  --allow-unauthenticated
  --startup-probe "httpGet.path=/v1/ready,httpGet.port=8080,initialDelaySeconds=5,periodSeconds=5,failureThreshold=36,timeoutSeconds=3"
)

if [ -n "${PRISM_SECRET_NAME}" ]; then
  DEPLOY_ARGS+=(
    --set-secrets "PRISM_API_KEYS=${PRISM_SECRET_NAME}:latest"
    --set-env-vars "^@^PRISM_ASR_MAX_CONCURRENCY=1@PRISM_ASR_MAX_QUEUE=24@PRISM_DEV_OPEN_AUTH=0@PRISM_CORS_ORIGIN=${PRISM_CORS_ORIGIN}"
  )
else
  # 使用 ^@^ 自定义分隔符，防止多 Key 逗号被 gcloud 误拆分
  DEPLOY_ARGS+=(
    --set-env-vars "^@^PRISM_API_KEYS=${PRISM_API_KEYS}@PRISM_ASR_MAX_CONCURRENCY=1@PRISM_ASR_MAX_QUEUE=24@PRISM_DEV_OPEN_AUTH=0@PRISM_CORS_ORIGIN=${PRISM_CORS_ORIGIN}"
  )
fi

gcloud "${DEPLOY_ARGS[@]}"

echo "✅ 部署完成！将上方输出的 HTTPS URL 填入 form-schema 的 createPrismSpeechProvider({ baseUrl, apiKey }) 即可使用。"
