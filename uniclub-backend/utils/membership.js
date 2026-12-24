const EnrolledUser = require('../models/EnrolledUser');
const User = require('../models/User');
const { normalizeRole } = require('./roles');

// A roster removal does not delete the login account. Cached enrollment and
// client-supplied JWT roles are insufficient for class-only data.
async function currentMember(req) {
  if (!req.user?.userId) return false;
  if (req.membershipChecked !== undefined) return req.membershipChecked;
  const account = req.account || await User.findById(req.user.userId).select('role isAdmin isEnrolled uniqueId');
  const allowed = !!account && (normalizeRole(account) === 'admin' ||
    (account.isEnrolled === true && typeof account.uniqueId === 'string' && !!account.uniqueId &&
      !!await EnrolledUser.exists({ uniqueId: account.uniqueId })));
  req.membershipChecked = allowed;
  return allowed;
}

async function requireClubMembership(req, res, next) {
  if (!req.user?.userId) return res.status(401).json({ error: '请先登录。' });
  try {
    if (!await currentMember(req)) return res.status(403).json({ error: '仅限在册班级成员。' });
  } catch {
    return res.status(503).json({ error: '暂时无法验证班级身份。' });
  }
  return next();
}

async function canReadProfile(req, target) {
  if (!target) return false;
  if (req.user?.userId && String(target._id) === req.user.userId) return true;
  const visibility = target.settings?.profileVisibility;
  if (visibility === 'public') return true;
  if (visibility === 'club-members' || visibility == null) return currentMember(req);
  return false;
}

module.exports = { currentMember, requireClubMembership, canReadProfile };
