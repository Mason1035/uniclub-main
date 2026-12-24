const User = require('../models/User');
const Follow = require('../models/Follow');
const { readPost, isObjectId, postDto } = require('../utils/socialAccess');
const { requireClubMembership, canReadProfile } = require('../utils/membership');

async function checkPostPrivacy(req, res, next) {
  if (!req.user?.userId) return res.status(401).json({ error: '请先登录。' });
  try {
    const post = await readPost(req, req.params.id);
    if (!post) return res.status(404).json({ error: '动态不存在或不可见。' });
    req.post = postDto(post);
  } catch {
    return res.status(503).json({ error: '暂时无法核实动态权限。' });
  }
  next();
}

async function checkUserProfilePrivacy(req, res, next) {
  if (!req.user?.userId) return res.status(401).json({ error: '请先登录。' });
  try {
    const target = isObjectId(req.params.userId) && await User.findById(req.params.userId).select('settings.profileVisibility');
    if (!await canReadProfile(req, target)) return res.status(404).json({ error: '用户不存在或不可见。' });
    req.targetUser = target;
  } catch {
    return res.status(503).json({ error: '暂时无法核实用户权限。' });
  }
  next();
}

const blockUnauthorizedActions = async (req, res, next) => {
  try {
    const targetUserId = req.params.userId || req.params.targetUserId;
    if (!isObjectId(targetUserId)) return res.status(400).json({ error: '无效的用户编号。' });
    const requestingUserId = req.user?.userId;

    if (!requestingUserId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    // Check if the requesting user has been blocked
    const blockRelationship = await Follow.findOne({
      followerId: requestingUserId,
      followingId: targetUserId,
      status: 'blocked'
    });

    if (blockRelationship) {
      return res.status(403).json({ error: 'Action not allowed: User blocked' });
    }

    // Check if the target user has blocked the requesting user
    const reverseBlockRelationship = await Follow.findOne({
      followerId: targetUserId,
      followingId: requestingUserId,
      status: 'blocked'
    });

    if (reverseBlockRelationship) {
      return res.status(403).json({ error: 'Action not allowed: You are blocked' });
    }

    next();

  } catch (error) {
    console.error('Error checking block status:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

module.exports = {
  checkPostPrivacy,
  checkUserProfilePrivacy,
  blockUnauthorizedActions,
  requireClubMembership
};
