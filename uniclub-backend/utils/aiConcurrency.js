const { AiError } = require('./aiSecret');
const cancelled = () => new AiError('CANCELLED', '请求已取消。', 499);

// A process-wide FIFO for actual model calls, shared by member, admin and
// background clients. Waiting happens before any token budget is reserved.
class AiScheduler {
  constructor({ maxConcurrent = 16, maxQueued = 64, queueTimeoutMs = 45000 } = {}) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || !Number.isSafeInteger(maxQueued) || maxQueued < 0 || !Number.isSafeInteger(queueTimeoutMs) || queueTimeoutMs < 1) throw new RangeError('Invalid AI concurrency limits');
    this.maxConcurrent = maxConcurrent; this.maxQueued = maxQueued; this.queueTimeoutMs = queueTimeoutMs;
    this.active = 0; this.waiting = [];
  }
  get busy() { return this.active >= this.maxConcurrent; }
  permit() {
    let released = false;
    return () => {
      if (released) return;
      released = true; this.active--;
      this.waiting.shift()?.grant();
    };
  }
  acquire({ signal } = {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (!this.busy) { this.active++; return Promise.resolve(this.permit()); }
    if (this.waiting.length >= this.maxQueued) return Promise.reject(new AiError('AI_QUEUE_FULL', '当前使用 AI 的人数较多，请稍后再试。', 503));
    return new Promise((resolve, reject) => {
      let timer;
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const cancel = error => {
        const index = this.waiting.indexOf(entry);
        if (index < 0) return;
        this.waiting.splice(index, 1); cleanup(); reject(error);
      };
      const abort = () => cancel(cancelled());
      const entry = { grant: () => { cleanup(); this.active++; resolve(this.permit()); } };
      this.waiting.push(entry);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => cancel(new AiError('AI_QUEUE_TIMEOUT', 'AI 排队等待较久，请稍后重新提问。', 503)), this.queueTimeoutMs);
      if (signal?.aborted) abort();
    });
  }
}
function limit(name, fallback, min = 1) {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}
const completionScheduler = new AiScheduler({
  maxConcurrent: limit('AI_MAX_CONCURRENT', 16), maxQueued: limit('AI_MAX_QUEUE', 64, 0), queueTimeoutMs: limit('AI_QUEUE_TIMEOUT_MS', 45000),
});
module.exports = { AiScheduler, completionScheduler };
