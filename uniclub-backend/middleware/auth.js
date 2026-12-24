const User = require('../models/User');
const { roleInfo } = require('../utils/roles');
const { readSession, hasSession } = require('../utils/webSession');
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET environment variable is not set');

function middleware({ media = false, optional = false } = {}) {
  return async (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    if (optional && !hasSession(req)) return next();
    let claims;
    try {
      ({ claims } = readSession(req, process.env.JWT_SECRET, { media }));
      if (claims.mediaOnly && !media) throw new Error('Media session');
    } catch {
      if (optional) return next();
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    try {
      const account = await User.findById(claims.userId).select('tokenVersion role isAdmin uniqueId isEnrolled');
      if (!account || (account.tokenVersion || 0) !== (claims.tokenVersion || 0)) {
        if (optional) return next();
        return res.status(401).json({ error: 'Session expired; please sign in again' });
      }
      req.user = { ...claims, ...roleInfo(account) };
      req.account = account;
    } catch {
      return res.status(503).json({ error: 'Authentication service unavailable' });
    }
    return next();
  };
}
const authenticateToken = middleware();
authenticateToken.media = middleware({ media: true });
authenticateToken.optionalMedia = middleware({ media: true, optional: true });
module.exports = authenticateToken;
