const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'ai-concurrency-isolated-tests';
const admin = '111111111111111111111111';
const member = '222222222222222222222222';
const accounts = { [admin]: { _id: admin, role: 'admin' }, [member]: { _id: member, role: 'student' } };
const query = value => ({ select() { return this; }, lean: async () => value, then(a, b) { return Promise.resolve(value).then(a, b); } });
const userModule = require.resolve('../models/User');
require.cache[userModule] = { id: userModule, filename: userModule, loaded: true, exports: { findById: id => query(accounts[id]) } };
const { createAssistantRouter } = require('../routes/assistantRouter');
const { createAiRouter } = require('../routes/admin/ai');
const { passthroughUsage } = require('./fixtures/assistantUsageScope');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  const gate = deferred(), memberStopped = deferred();
  const app = express(); app.use(express.json());
  app.use('/api/assistant', createAssistantRouter({ requestLimit: 1000, service: {
    async chat(userId, body, _files, { onDelta, signal }) {
      if (body.prompt === 'hold') await Promise.race([gate.promise, new Promise(resolve => signal.addEventListener('abort', () => { memberStopped.resolve(); resolve(); }, { once: true }))]);
      const answer = `${userId}:${body.prompt}`; await onDelta?.(answer); return { answer };
    },
  } }));
  app.use('/api/admin/ai', createAiRouter({ withUsage: passthroughUsage, assistant: {
    async generate(body, _files, { onDelta }) { if (body.prompt === 'hold') await gate.promise; const answer = `admin:${body.prompt}`; await onDelta?.(answer); return { answer }; },
  } }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { gate.resolve(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const post = (surface, prompt, owner = admin, signal) => fetch(`http://127.0.0.1:${server.address().port}/api/${surface}`, {
    method: 'POST', headers: { Authorization: `Bearer ${jwt.sign({ userId: owner }, process.env.JWT_SECRET)}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(surface === 'assistant/chat' ? { prompt } : { scenario: 'free', prompt }), signal,
  });
  return { post, gate, memberStopped };
}

test('the same account can use the member and admin assistants simultaneously', { timeout: 5000 }, async t => {
  const { post, gate } = await fixture(t);
  const front = await post('assistant/chat', 'hold');
  assert.equal(front.status, 200);
  const back = await post('admin/ai/generate', '后台独立问题');
  assert.equal(back.status, 200, 'a member request must not block the admin workspace');
  assert.match(await back.text(), /admin:后台独立问题/);
  gate.resolve();
  assert.match(await front.text(), /event: result/);
});

test('different members run independently while duplicate sends remain protected', { timeout: 5000 }, async t => {
  const { post, gate } = await fixture(t);
  const held = await post('assistant/chat', 'hold');
  const duplicate = await post('assistant/chat', 'duplicate');
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'AI_BUSY');
  const other = await post('assistant/chat', '自己的问题', member);
  assert.equal(other.status, 200);
  const text = await other.text();
  assert.match(text, new RegExp(`${member}:自己的问题`));
  assert.doesNotMatch(text, new RegExp(admin));
  gate.resolve(); await held.text();
  const next = await post('assistant/chat', '再次提问');
  assert.equal(next.status, 200); await next.text();
});

test('stopping the member answer leaves the admin answer running and frees only the member slot', { timeout: 5000 }, async t => {
  const { post, gate, memberStopped } = await fixture(t), controller = new AbortController();
  const front = await post('assistant/chat', 'hold', admin, controller.signal);
  const back = await post('admin/ai/generate', 'hold');
  assert.equal(front.status, 200); assert.equal(back.status, 200);
  controller.abort(); await front.text().catch(() => undefined); await memberStopped.promise;
  await new Promise(resolve => setImmediate(resolve));
  const nextFront = await post('assistant/chat', '新的前台问题');
  assert.equal(nextFront.status, 200); assert.match(await nextFront.text(), /新的前台问题/);
  const duplicateBack = await post('admin/ai/generate', '不可覆盖原请求');
  assert.equal(duplicateBack.status, 409); await duplicateBack.text();
  gate.resolve(); assert.match(await back.text(), /event: result/);
});
