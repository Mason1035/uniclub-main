const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AiScheduler } = require('../utils/aiConcurrency');
const { DeepSeekAssistant } = require('../services/DeepSeekAssistant');
const { AssistantQuotaService, withAssistantUsage } = require('../services/AssistantQuotaService');
const { createQuotaModel, createUsageService } = require('./fixtures/assistantQuotaMemory');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const message = text => [{ role: 'user', content: text }];
const reply = (text, tokens = 12) => ({ data: { choices: [{ message: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: tokens - 2, completion_tokens: 2, total_tokens: tokens } } });
const owner = '111111111111111111111111';
function accounting() {
  return { quotaService: new AssistantQuotaService({ quotaModel: createQuotaModel(), legacyUsageModel: { find() { return { select() { return this; }, lean: async () => [] }; } } }), usageService: createUsageService() };
}

test('capacity is bounded, queued requests start in arrival order and release is idempotent', async () => {
  const queue = new AiScheduler({ maxConcurrent: 2, maxQueued: 2 });
  const first = await queue.acquire(), second = await queue.acquire();
  const order = [];
  const third = queue.acquire().then(release => { order.push(3); return release; });
  const fourth = queue.acquire().then(release => { order.push(4); return release; });
  await assert.rejects(queue.acquire(), { code: 'AI_QUEUE_FULL' });
  first(); const releaseThird = await third; first();
  assert.deepEqual(order, [3]);
  second(); const releaseFourth = await fourth;
  assert.deepEqual(order, [3, 4]);
  releaseThird(); releaseFourth();
  assert.equal(queue.busy, false);
});

test('cancelling and timing out remove waiting requests and leave capacity reusable', async () => {
  const queue = new AiScheduler({ maxConcurrent: 1, maxQueued: 1, queueTimeoutMs: 20 });
  const release = await queue.acquire(), controller = new AbortController();
  const cancelled = queue.acquire({ signal: controller.signal }); controller.abort();
  await assert.rejects(cancelled, { code: 'CANCELLED' });
  await assert.rejects(queue.acquire(), { code: 'AI_QUEUE_TIMEOUT' });
  release();
  const next = await queue.acquire(); next();
  await assert.rejects(queue.acquire({ signal: controller.signal }), { code: 'CANCELLED' });
  assert.equal(queue.busy, false);
});

test('different assistant instances share capacity and forward queue status', async () => {
  const scheduler = new AiScheduler({ maxConcurrent: 1 });
  const entered = deferred(), gate = deferred(), queued = deferred(); const calls = [];
  const httpClient = { async post(_path, body) { calls.push(body); if (calls.length === 1) { entered.resolve(); await gate.promise; } return reply(body.messages[0].content); } };
  const front = new DeepSeekAssistant({ httpClient, scheduler }), back = new DeepSeekAssistant({ httpClient, scheduler });
  const first = front.completion('fixture', message('前台')); await entered.promise;
  const statuses = [];
  const second = back.completion('fixture', message('后台'), { onStatus(status) { statuses.push(status.phase); if (status.phase === 'queued') queued.resolve(); } });
  await queued.promise;
  assert.equal(calls.length, 1);
  gate.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(result => result.answer), ['前台', '后台']);
  assert.deepEqual(statuses, ['queued', 'answering']);
});

test('a cancelled queued completion never calls the provider or reserves tokens', async () => {
  const scheduler = new AiScheduler({ maxConcurrent: 1 }); const release = await scheduler.acquire();
  const scope = accounting(), queued = deferred(), controller = new AbortController(); let calls = 0;
  const client = new DeepSeekAssistant({ scheduler, httpClient: { async post() { calls++; return reply('不应调用'); } } });
  const pending = withAssistantUsage(owner, () => client.completion('fixture', message('等待中的问题'), { signal: controller.signal, onStatus() { queued.resolve(); } }), scope);
  await queued.promise; controller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' }); release();
  assert.equal(calls, 0);
  assert.equal((await scope.quotaService.status(owner)).reservedTokens, 0);
  assert.equal([...scope.usageService.rows.values()][0].state, 'cancelled');
});

test('retrying a failed provider call releases its slot before reacquiring', { timeout: 2000 }, async () => {
  const scheduler = new AiScheduler({ maxConcurrent: 1, queueTimeoutMs: 500 }); let calls = 0;
  const client = new DeepSeekAssistant({ scheduler, httpClient: { async post() { if (++calls === 1) throw { response: { status: 503 } }; return reply('重试成功'); } } });
  const result = await client.completion('fixture', message('问题'), { retries: 1 });
  assert.equal(result.answer, '重试成功'); assert.equal(calls, 2); assert.equal(scheduler.busy, false);
});

test('concurrent accounts and surfaces keep provider identity, answers and token ledgers isolated', async () => {
  const scheduler = new AiScheduler({ maxConcurrent: 2 }), scope = accounting(); const requests = [];
  const client = new DeepSeekAssistant({ scheduler, httpClient: { async post(_path, body) { requests.push(body); await new Promise(resolve => setImmediate(resolve)); return reply(body.messages[0].content, body.messages[0].content === '后台独立上下文' ? 30 : 12); } } });
  const other = '222222222222222222222222';
  const inputs = [[owner, 'member', '前台私有上下文'], [owner, 'admin', '后台独立上下文'], [other, 'member', '其他成员上下文']];
  const results = await Promise.all(inputs.map(([userId, source, prompt]) => withAssistantUsage(userId, () => client.completion('fixture', message(prompt)), { ...scope, source })));
  assert.deepEqual(results.map(result => result.result.answer), inputs.map(input => input[2]));
  assert.deepEqual(results.map(result => result.usage.totalTokens), [12, 30, 12]);
  assert.equal((await scope.quotaService.status(owner)).usedTokens, 42);
  assert.equal((await scope.quotaService.status(other)).usedTokens, 12);
  const rows = [...scope.usageService.rows.values()];
  assert.equal(rows.filter(row => row.owner === owner).length, 2); assert.equal(rows.filter(row => row.owner === other).length, 1);
  assert.ok(requests[0].user_id); assert.equal(requests[0].user_id, requests[1].user_id); assert.notEqual(requests[0].user_id, requests[2].user_id);
  assert.ok(requests.every(body => !body.user_id.includes(owner) && !body.user_id.includes(other)));
});

test('50 members plus a simultaneous admin request complete within the configured concurrency cap', async () => {
  const scheduler = new AiScheduler({ maxConcurrent: 8, maxQueued: 64 }), scope = accounting();
  let active = 0, peak = 0, calls = 0;
  const httpClient = { async post(_path, body) {
    calls++; active++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    return reply(body.messages[0].content);
  } };
  const front = new DeepSeekAssistant({ scheduler, httpClient }), back = new DeepSeekAssistant({ scheduler, httpClient });
  const members = Array.from({ length: 50 }, (_, index) => String(index + 1).padStart(24, '0'));
  const jobs = members.map(userId => ({ userId, source: 'member', client: front, prompt: `仅属于${userId}的回答` }));
  jobs.push({ userId: members[0], source: 'admin', client: back, prompt: '管理员工作区的独立回答' });
  const results = await Promise.all(jobs.map(job => withAssistantUsage(job.userId, () => job.client.completion('fixture', message(job.prompt)), { ...scope, source: job.source })));
  assert.equal(peak, 8); assert.equal(calls, 51); assert.equal(scheduler.busy, false);
  assert.deepEqual(results.map(result => result.result.answer), jobs.map(job => job.prompt));
  assert.ok(results.every(result => result.usage.totalTokens === 12));
  assert.equal((await scope.quotaService.status(members[0])).usedTokens, 24);
  assert.equal((await scope.quotaService.status(members[49])).usedTokens, 12);
});
