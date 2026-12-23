const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createLlmGateway } = require('../routes/llmGateway');
const secret = 'isolated-test-gateway-secret-at-least-32-characters';
const sessionSecret = 'isolated-test-classhub-session-secret';
const id = '111111111111111111111111';
let account, roster, upstream, server, origin, captured;
const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
before(async () => {
  upstream = await listen(http.createServer((req, res) => {
    captured = { path: req.url, headers: req.headers };
    res.setHeader('Set-Cookie', 'token=must-not-overwrite-site-login; Path=/');
    res.setHeader('Content-Type', 'application/json');
    req.resume(); req.on('end', () => res.end(JSON.stringify({ ok: true })));
  }));
  const app = express();
  app.use(createLlmGateway({ secret, sessionSecret, target: `http://127.0.0.1:${upstream.address().port}`, UserModel: { findById() { return { select() { return this; }, lean: async () => account }; } }, RosterModel: { exists: async () => roster } }));
  server = await listen(app); origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { for (const s of [server, upstream]) { s.closeAllConnections(); await new Promise(r => s.close(r)); } });
beforeEach(() => { account = { _id: id, name: '本班学生', uniqueId: 'student', isEnrolled: true, role: 'student', tokenVersion: 0 }; roster = true; captured = null; });
const token = claims => jwt.sign({ userId: id, tokenVersion: 0, ...claims }, sessionSecret, { expiresIn: '1h' });
const session = value => fetch(`${origin}/api/llm/session`, { method: 'POST', headers: { Authorization: `Bearer ${value || token()}` } });
const request = (path, options = {}) => fetch(`${origin}/LLM${path}`, { ...options, headers: { Cookie: `classhub_llm=${token()}`, ...options.headers } });
test('anonymous visitors need ClassHub login and cannot forge an admin header', async () => {
  const response = await fetch(`${origin}/LLM/`, { redirect: 'manual', headers: { 'x-classhub-identity': 'admin' } });
  assert.equal(response.status, 302); assert.equal(response.headers.get('location'), '/llm-access');
  assert.equal((await fetch(`${origin}/LLM/api/config`)).status, 401);
  assert.equal(captured, null);
});
test('current student gets a scoped HTTP-only session and minimal signed upstream identity', async () => {
  const response = await session(); assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Path=\/LLM/);
  const result = await request('/api/v1/auths/', { headers: { Authorization: 'Bearer stolen-other-token', 'X-ClassHub-Role': 'admin', 'X-ClassHub-Identity': 'forged', 'X-Forwarded-For': 'untrusted' } });
  assert.equal(result.status, 200); assert.equal(result.headers.get('set-cookie'), null);
  assert.equal(captured.path, '/api/v1/auths/');
  assert.equal(captured.headers.authorization, undefined); assert.equal(captured.headers.cookie, undefined); assert.equal(captured.headers['x-forwarded-for'], undefined);
  const identity = jwt.verify(captured.headers['x-classhub-identity'], secret, { algorithms: ['HS256'], audience: 'classhub-llm', issuer: 'classhub' });
  assert.equal(identity.sub, id); assert.equal(identity.role, 'user'); assert.equal(identity.name, '本班学生'); assert.ok(identity.exp - identity.iat <= 30);
});
test('removed or unenrolled students are rejected even with an old valid session', async () => {
  roster = false; assert.equal((await session()).status, 403); assert.equal((await request('/api/config')).status, 403);
  roster = true; account.isEnrolled = false; assert.equal((await session()).status, 403);
});
test('administrator access is resolved from database, never the JWT role', async () => {
  roster = false;
  assert.equal((await session(token({ role: 'admin', isAdmin: true }))).status, 403);
  account.role = 'admin'; assert.equal((await session()).status, 200);
  await request('/api/config'); assert.equal(jwt.decode(captured.headers['x-classhub-identity']).role, 'admin');
  account.role = 'student'; assert.equal((await request('/api/config')).status, 403);
});
test('expired/revoked sessions and disabled gateway fail closed', async () => {
  account.tokenVersion = 1; assert.equal((await request('/api/config')).status, 401);
  const expired = jwt.sign({ userId: id, exp: 1 }, sessionSecret); assert.equal((await session(expired)).status, 401);
});
test('native signup and cross-site mutations are blocked', async () => {
  assert.equal((await request('/api/v1/auths/signup', { method: 'POST' })).status, 403);
  assert.equal((await request('/api/chat/completions', { method: 'POST', headers: { Origin: 'https://another.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal(captured, null);
});
test('logout clears only the workspace cookie', async () => {
  const response = await fetch(`${origin}/api/llm/session`, { method: 'DELETE' });
  assert.equal(response.status, 204); assert.match(response.headers.get('set-cookie'), /classhub_llm=;/); assert.match(response.headers.get('set-cookie'), /Path=\/LLM/);
});
