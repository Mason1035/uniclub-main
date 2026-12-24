const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');

const secure = () => process.env.NODE_ENV === 'production';
const name = () => secure() ? '__Host-classhub' : 'classhub_session';
const options = () => ({ path: '/', sameSite: 'strict', httpOnly: true, secure: secure() });
function cookie(req) {
  const raw = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(name() + '='));
  return raw ? raw.slice(name().length + 1) : '';
}
function issueSession(req, res, claims) {
  const browser = req.body?.browserSession === true || Boolean(req.get('Origin') || req.get('Sec-Fetch-Site'));
  const sid = browser ? `web:${claims.userId}:${randomUUID()}` : undefined;
  const signed = jwt.sign({ ...claims, sid }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '7d' });
  res.set('Cache-Control', 'private, no-store');
  if (browser) res.cookie(name(), signed, { ...options(), maxAge: 7 * 86400000 });
  // Web clients store a random request marker. It is useless without the
  // HttpOnly cookie. Non-browser clients retain the bearer API contract.
  return sid || signed;
}
function clearCookies(res) {
  res.clearCookie(name(), options());
  res.clearCookie('classhub_llm', { ...options(), path: '/LLM' });
}
function readSession(req, secret, { media = false } = {}) {
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
  const paired = bearer?.startsWith('web:');
  const cookieOnly = media && !req.headers.authorization && ['GET', 'HEAD'].includes(req.method);
  if ((paired || cookieOnly) && req.get('Sec-Fetch-Site') === 'cross-site') throw new jwt.JsonWebTokenError('Cross-site session');
  const token = paired || cookieOnly ? cookie(req) : bearer;
  const claims = jwt.verify(token || '', secret, { algorithms: ['HS256'] });
  if (!claims || typeof claims !== 'object' || !/^[a-f0-9]{24}$/i.test(claims.userId || '') ||
      (paired && claims.sid !== bearer) || (cookieOnly && !claims.sid)) {
    throw new jwt.JsonWebTokenError('Invalid session');
  }
  return { token, claims };
}
// Let sessions established before the cookie migration render protected images
// after the normal /me revalidation. This cookie can only authorize media GETs.
function enableMedia(req, res) {
  if (req.user.sid || !req.user.exp) return;
  const seconds = Math.min(86400 * 7, req.user.exp - Math.floor(Date.now() / 1000));
  if (seconds <= 0) return;
  const token = jwt.sign({ userId: req.user.userId, tokenVersion: req.user.tokenVersion || 0,
    sid: 'media:' + randomUUID(), mediaOnly: true }, process.env.JWT_SECRET, { expiresIn: seconds });
  res.cookie(name(), token, { ...options(), maxAge: seconds * 1000 });
}
module.exports = { readSession, issueSession, clearCookies, enableMedia, hasSession: req => !!(req.headers.authorization || cookie(req)) };
