const express = require('express');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const { normalizeRole } = require('../utils/roles');

const COOKIE = 'classhub_llm';
const BASE = '/LLM';
const cookieOptions = () => ({ httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: BASE });
const failure = (status, message) => Object.assign(new Error(message), { status });

function createLlmGateway({
  UserModel = require('../models/User'),
  RosterModel = require('../models/EnrolledUser'),
  secret = process.env.LLM_GATEWAY_SECRET,
  sessionSecret = process.env.JWT_SECRET,
  target = process.env.LLM_INTERNAL_URL || 'http://127.0.0.1:8090',
} = {}) {
  const router = express.Router();
  const upstream = new URL(target);
  // The AI service is private. Never turn a configuration error into a public proxy.
  if (upstream.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(upstream.hostname) || upstream.username || upstream.password || upstream.pathname !== '/') throw new Error('LLM_INTERNAL_URL must be a loopback HTTP origin');
  const configured = () => typeof secret === 'string' && secret.length >= 32;
  async function identity(token) {
    let claims;
    try { claims = jwt.verify(token || '', sessionSecret, { algorithms: ['HS256'] }); }
    catch { throw failure(401, '请先登录班级网站。'); }
    if (!/^[a-f0-9]{24}$/i.test(claims.userId || '')) throw failure(401, '登录已失效，请重新登录。');
    const account = await UserModel.findById(claims.userId).select('name uniqueId role isAdmin isEnrolled tokenVersion').lean();
    if (!account || (account.tokenVersion || 0) !== (claims.tokenVersion || 0)) throw failure(401, '登录已失效，请重新登录。');
    const admin = normalizeRole(account) === 'admin';
    if (!admin && (account.isEnrolled !== true || !await RosterModel.exists({ uniqueId: account.uniqueId }))) throw failure(403, '此 AI 工作区仅向本班在册学生和管理员开放。');
    return { sub: String(account._id), name: account.name || '班级成员', role: admin ? 'admin' : 'user', exp: claims.exp };
  }
  function sendError(res, error) {
    const status = error.status || 503;
    return res.status(status).json({ detail: status === 503 ? 'AI 工作区暂时无法连接，请稍后重试。' : error.message });
  }
  router.post('/api/llm/session', express.json({ limit: '1kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!configured()) return res.status(503).json({ detail: 'AI 工作区尚未完成服务器配置。' });
    const token = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '')?.[1];
    try {
      const user = await identity(token);
      res.cookie(COOKIE, token, { ...cookieOptions(), maxAge: Math.max(0, Math.min((user.exp || 0) * 1000 - Date.now(), 24 * 3600 * 1000)) });
      res.json({ url: `${BASE}/`, role: user.role });
    } catch (error) { sendError(res, error); }
  });
  router.delete('/api/llm/session', (_req, res) => {
    res.clearCookie(COOKIE, cookieOptions()).set('Cache-Control', 'no-store').status(204).end();
  });
  router.use(async (req, res, next) => {
    if (req.path !== BASE && !req.path.startsWith(`${BASE}/`)) return next();
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff' });
    if (!configured()) return res.status(503).json({ detail: 'AI 工作区尚未完成服务器配置。' });
    let token;
    try { token = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1); token = token && decodeURIComponent(token); }
    catch { /* Malformed cookie is treated as logged out. */ }
    let user;
    try { user = await identity(token); }
    catch (error) {
      if (error.status === 401 && req.method === 'GET' && (req.path === BASE || req.path === `${BASE}/` || req.headers.accept?.includes('text/html') && !/^\/LLM\/(api|openai|ollama|ws|static|_app|cache)(\/|$)/.test(req.path) && !req.path.includes('.'))) return res.redirect('/llm-access');
      return sendError(res, error);
    }
    const path = req.url.slice(BASE.length) || '/';
    if (/^\/api\/v1\/auths(?:\/|$)/.test(path) && !(req.method === 'GET' && path === '/api/v1/auths/')) return res.status(403).json({ detail: '账号和身份请在班级网站管理。' });
    // Cookie authentication must not permit a cross-site form or fetch to spend credits.
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.headers.origin;
      if (req.headers['sec-fetch-site'] === 'cross-site' || origin && new URL(origin).host !== req.headers.host) return res.status(403).json({ detail: '请从班级网站发起请求。' });
    }
    const assertion = jwt.sign({ sub: user.sub, name: user.name, role: user.role }, secret, { algorithm: 'HS256', audience: 'classhub-llm', issuer: 'classhub', expiresIn: 30 });
    // No browser credentials, forwarding headers or trusted-header claims reach the worker.
    const headers = { 'x-classhub-identity': assertion, host: upstream.host };
    for (const name of ['content-type', 'content-length', 'accept', 'accept-language', 'range', 'if-none-match']) if (req.headers[name]) headers[name] = req.headers[name];
    const proxy = http.request({ hostname: upstream.hostname, port: upstream.port || 80, method: req.method, path, headers }, incoming => {
      res.status(incoming.statusCode);
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined && !['set-cookie', 'connection', 'transfer-encoding', 'cache-control', 'access-control-allow-origin'].includes(name)) res.setHeader(name, name === 'location' && value.startsWith('/') ? `${BASE}${value}` : value);
      }
      incoming.on('error', () => res.destroy());
      incoming.pipe(res);
    });
    proxy.setTimeout(300000, () => proxy.destroy(new Error('timeout')));
    proxy.on('error', () => { if (!res.headersSent) sendError(res, failure(503, '')); else res.destroy(); });
    req.on('aborted', () => proxy.destroy());
    res.on('close', () => { if (!res.writableEnded) proxy.destroy(); });
    req.pipe(proxy);
  });
  return router;
}
module.exports = { createLlmGateway };
