/**
 * 有界 GPU 并发排队与背压调度器（Bounded GPU Concurrency Queue）：
 * - 严格限制同时打入 GPU 的推理数量，避免多请求并发直接 OOM 崩卡；
 * - 超过排队上限立即快速失败（429 Too Many Requests + Retry-After）；
 * - 支持等待阶段超时熔断与调用方断开取消，实时输出队列与延迟指标。
 */
export class QueueOverloadedError extends Error {
  constructor(laneName, maxQueue) {
    super(`推理队列已满（${laneName} 最多排队 ${maxQueue} 个请求），请稍后重试`)
    this.name = 'QueueOverloadedError'
    this.status = 429
    this.code = 'QUEUE_OVERLOADED'
    this.retryAfterSec = 2
  }
}

export class QueueTimeoutError extends Error {
  constructor(laneName, timeoutMs) {
    super(`推理等待或执行超时（${laneName} 超过 ${timeoutMs}ms）`)
    this.name = 'QueueTimeoutError'
    this.status = 504
    this.code = 'INFERENCE_TIMEOUT'
  }
}

export class BoundedGpuQueue {
  constructor({ name, maxConcurrency = 2, maxQueue = 24, defaultTimeoutMs = 45000 }) {
    this.name = name
    this.maxConcurrency = Math.max(1, maxConcurrency)
    this.maxQueue = Math.max(0, maxQueue)
    this.defaultTimeoutMs = Math.max(1000, defaultTimeoutMs)

    this.active = 0
    this.queue = []
    this.stats = {
      enqueued: 0,
      completed: 0,
      failed: 0,
      rejected429: 0,
      timedOut: 0,
      totalWaitMs: 0,
      totalExecMs: 0,
    }
  }

  run(taskFn, { timeoutMs = this.defaultTimeoutMs, signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('请求已取消'), { status: 499, code: 'CLIENT_ABORTED' }))
    }
    if (this.active >= this.maxConcurrency && this.queue.length >= this.maxQueue) {
      this.stats.rejected429 += 1
      return Promise.reject(new QueueOverloadedError(this.name, this.maxQueue))
    }

    this.stats.enqueued += 1
    const enqueuedAt = Date.now()

    return new Promise((resolve, reject) => {
      let settled = false
      let onAbort = null
      const cleanup = () => {
        clearTimeout(entry.timer)
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
          onAbort = null
        }
      }
      const entry = {
        enqueuedAt,
        timeoutMs,
        signal,
        taskFn,
        timer: null,
        resolve: (val) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(val)
        },
        reject: (err) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        },
        aborted: false,
      }

      if (signal) {
        onAbort = () => {
          entry.aborted = true
          const idx = this.queue.indexOf(entry)
          if (idx >= 0) this.queue.splice(idx, 1)
          entry.reject(Object.assign(new Error('客户端已取消请求'), { status: 499, code: 'CLIENT_ABORTED' }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      entry.timer = setTimeout(() => {
        entry.aborted = true
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        this.stats.timedOut += 1
        entry.reject(new QueueTimeoutError(this.name, timeoutMs))
      }, timeoutMs)

      this.queue.push(entry)
      this._drain()
    })
  }

  _drain() {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift()
      if (!entry || entry.aborted) continue
      this.active += 1
      const startedAt = Date.now()
      const queueWaitMs = startedAt - entry.enqueuedAt
      this.stats.totalWaitMs += queueWaitMs

      Promise.resolve()
        .then(() => entry.taskFn({ queueWaitMs }))
        .then((result) => {
          const execMs = Date.now() - startedAt
          this.stats.totalExecMs += execMs
          this.stats.completed += 1
          entry.resolve({ result, queueWaitMs, execMs })
        })
        .catch((err) => {
          this.stats.failed += 1
          entry.reject(err)
        })
        .finally(() => {
          this.active = Math.max(0, this.active - 1)
          this._drain()
        })
    }
  }

  snapshot() {
    const done = Math.max(1, this.stats.completed)
    return {
      lane: this.name,
      active: this.active,
      queued: this.queue.length,
      maxConcurrency: this.maxConcurrency,
      maxQueue: this.maxQueue,
      ...this.stats,
      avgWaitMs: this.stats.completed > 0 ? Math.round(this.stats.totalWaitMs / done) : 0,
      avgExecMs: this.stats.completed > 0 ? Math.round(this.stats.totalExecMs / done) : 0,
    }
  }
}
