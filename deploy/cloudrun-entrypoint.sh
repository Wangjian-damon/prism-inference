#!/usr/bin/env bash
set -euo pipefail

# Google Cloud Run GPU 单容器启动脚本：
# 1. 后台拉起本地 Python FunASR GPU 推理服务（127.0.0.1:8081，外部不可直连；后台异步加载显存权重）
# 2. 拉起 Node 统一推理网关（0.0.0.0:${PORT:-8080}，通过 /v1/ready 向 Cloud Run startup probe 汇报真实就绪态）
# 3. 保持父进程守护，转发 SIGTERM / SIGINT 给双进程并在任一进程异常退出时返回非零状态码

python3 /app/asr/server.py &
ASR_PID=$!
GATEWAY_PID=""

cleanup() {
  echo '{"event":"shutdown","signal":"caught"}'
  if [ -n "${GATEWAY_PID}" ]; then
    kill -TERM "${GATEWAY_PID}" 2>/dev/null || true
  fi
  kill -TERM "${ASR_PID}" 2>/dev/null || true
  wait "${GATEWAY_PID}" 2>/dev/null || true
  wait "${ASR_PID}" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT

# 等待 Python HTTP 端口开始监听（PRISM_ASR_WARMUP_ASYNC=1 模式下通常 <2s 完成端口绑定，显存加载在后台继续）
for _ in $(seq 1 30); do
  if ! kill -0 "${ASR_PID}" 2>/dev/null; then
    echo '{"event":"fatal","reason":"asr_exited_during_boot"}' >&2
    exit 1
  fi
  if curl -sf "http://127.0.0.1:${ASR_PORT:-8081}/internal/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

node /app/gateway/index.mjs &
GATEWAY_PID=$!

# 任一子进程退出即触发清理并返回对应退出码，避免单边僵死
wait -n "${ASR_PID}" "${GATEWAY_PID}"
EXIT_CODE=$?
cleanup
exit "${EXIT_CODE}"
