/**
 * 零依赖单 Key 滑动窗口限流器（Per-Key Sliding Window Rate Limiter）：
 * - 按鉴权 Key（或开发模式下客户端 IP）独立隔离配额，防止单个异常调用方占满全局 GPU 队列；
 * - 超限时返回 `retryAfterSec`、`limit`、`remaining`，供网关输出标准 429 + Retry-After；
 * - 设置 `maxPerMinute <= 0` 时关闭限流（用于压测或内网信任场景）。
 */
export function createRateLimiter({ maxPerMinute = 120, windowMs = 60_000, maxBuckets = 2048 } = {}) {
  const limit = Number.isFinite(Number(maxPerMinute)) ? Math.floor(Number(maxPerMinute)) : 120
  const buckets = new Map()
  let rejected429 = 0

  function pruneOld(list, cutoff) {
    let idx = 0
    while (idx < list.length && list[idx] <= cutoff) idx += 1
    if (idx > 0) list.splice(0, idx)
  }

  return {
    check(bucketKey, now = Date.now()) {
      if (limit <= 0) {
        return { allowed: true, limit: 0, remaining: 0, retryAfterSec: 0 }
      }
      const key = String(bucketKey || 'anonymous')
      const cutoff = now - windowMs
      let list = buckets.get(key)
      if (!list) {
        if (buckets.size >= maxBuckets) {
          // 清理最老的空桶或头桶，防止恶意随机 IP 导致内存增长
          const firstKey = buckets.keys().next().value
          if (firstKey !== undefined) buckets.delete(firstKey)
        }
        list = []
        buckets.set(key, list)
      } else {
        pruneOld(list, cutoff)
      }

      if (list.length >= limit) {
        rejected429 += 1
        const retryAfterMs = Math.max(1000, list[0] + windowMs - now)
        return {
          allowed: false,
          limit,
          remaining: 0,
          retryAfterSec: Math.ceil(retryAfterMs / 1000),
        }
      }

      list.push(now)
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - list.length),
        retryAfterSec: 0,
      }
    },

    snapshot() {
      return {
        enabled: limit > 0,
        maxPerMinute: Math.max(0, limit),
        activeBuckets: buckets.size,
        rejected429,
      }
    },
  }
}
