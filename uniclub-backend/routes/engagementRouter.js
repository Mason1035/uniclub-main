const express = require('express');
const router = express.Router();
const EngagementService = require('../services/EngagementService');
const authenticateToken = require('../middleware/auth');
const { authenticateIfPresent } = require('../middleware/contentAccess');
const { authorizeParent, parentAccess, types, deny } = require('../middleware/parentAccess');
const { engagementWriteLimit } = require('../middleware/rateLimit');
const Comment = require('../models/Comment');
const { getCommentFilter } = require('../utils/commentFilter');
const commentTypes = { News: 'news', Event: 'event', Resource: 'resource', SocialPost: 'social' };
const guard = authorizeParent(({ params }) => ({ type: types[params.contentType], id: params.contentId }));
const bounded = value => Math.min(100, Math.max(1, parseInt(value, 10) || 20));

for (const [action, field] of Object.entries({ like: 'liked', save: 'saved', share: 'shared', view: 'viewed' })) {
  router.post('/' + action + '/:contentType/:contentId', authenticateToken, engagementWriteLimit, guard, async (req, res) => {
    const { contentType, contentId } = req.params;
    const userId = req.user.userId;
    if (action === 'share' && req.parent.item.allowShares === false) {
      return res.status(403).json({ error: '此内容不允许分享。' });
    }
    try {
      const current = await EngagementService.getUserEngagement(userId, contentType, contentId);
      const value = ['view', 'share'].includes(action) || !current?.[field];
      const engagement = current?.[field] === value ? current :
        await EngagementService.toggleEngagement(userId, contentType, contentId, action, value);
      return res.json({ success: true, [field]: value, engagement });
    } catch {
      return res.status(503).json({ error: '暂时无法更新互动信息。' });
    }
  });
}

// GET /api/engagement/user/liked/:contentType - get user's liked content
router.get('/user/liked/:contentType', authenticateToken, async (req, res) => {
  try {
    const { contentType } = req.params;
    const userId = req.user.userId;
    const { page = 1, limit = 20 } = req.query;

    const likedContent = await EngagementService.getUserLikedContent(
      userId,
      contentType,
      Math.min(10000, Math.max(1, parseInt(page, 10) || 1)),
      bounded(limit)
    );

    res.json({
      success: true,
      content: likedContent,
      page: Math.min(10000, Math.max(1, parseInt(page, 10) || 1)),
      limit: bounded(limit)
    });
  } catch (error) {
    console.error('Error getting user liked content:', error);
    res.status(500).json({ error: 'Failed to get liked content' });
  }
});

// GET /api/engagement/user/saved/:contentType - get user's saved content
router.get('/user/saved/:contentType', authenticateToken, async (req, res) => {
  try {
    const { contentType } = req.params;
    const userId = req.user.userId;
    const { page = 1, limit = 20 } = req.query;

    const savedContent = await EngagementService.getUserSavedContent(
      userId,
      contentType,
      Math.min(10000, Math.max(1, parseInt(page, 10) || 1)),
      bounded(limit)
    );

    res.json({
      success: true,
      content: savedContent,
      page: Math.min(10000, Math.max(1, parseInt(page, 10) || 1)),
      limit: bounded(limit)
    });
  } catch (error) {
    console.error('Error getting user saved content:', error);
    res.status(500).json({ error: 'Failed to get saved content' });
  }
});

// GET /api/engagement/user/saved - get all user's saved content (all types)
router.get('/user/saved', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { limit = 50 } = req.query;

    // Get saved content for all types
    const [newsContent, eventContent, resourceContent, socialContent] = await Promise.all([
      EngagementService.getUserSavedContent(userId, 'News', 1, bounded(limit)),
      EngagementService.getUserSavedContent(userId, 'Event', 1, bounded(limit)),
      EngagementService.getUserSavedContent(userId, 'Resource', 1, bounded(limit)),
      EngagementService.getUserSavedContent(userId, 'SocialPost', 1, bounded(limit))
    ]);

    res.json({
      success: true,
      content: {
        news: newsContent,
        events: eventContent,
        resources: resourceContent,
        social: socialContent
      },
      totalCount: newsContent.length + eventContent.length + resourceContent.length + socialContent.length
    });
  } catch (error) {
    console.error('Error getting all user saved content:', error);
    res.status(500).json({ error: 'Failed to get saved content' });
  }
});

router.get('/user/:contentType/:contentId', authenticateToken, guard, async (req, res) => {
  try {
    const { contentType, contentId } = req.params;
    const engagement = await EngagementService.getUserEngagement(req.user.userId, contentType, contentId);
    res.json({ success: true, engagement: engagement || { liked: false, saved: false, shared: false, viewed: false } });
  } catch {
    res.status(503).json({ error: '暂时无法查询互动信息。' });
  }
});

// GET /api/engagement/stats/:contentType/:contentId - get engagement stats for content
router.get('/stats/:contentType/:contentId', authenticateIfPresent, guard, async (req, res) => {
  try {
    const { contentType, contentId } = req.params;

    const commentType = Object.hasOwn(commentTypes, contentType) ? commentTypes[contentType] : undefined;
    const [stats, totalComments] = await Promise.all([
      EngagementService.getContentEngagementStats(contentType, contentId),
      commentType
        ? Comment.countDocuments(getCommentFilter(contentId, commentType, { topLevelOnly: true }))
          .catch(error => {
            console.error('Error getting comment count with engagement stats:', error.message);
            // Existing clients can still show likes/saves if comment counting fails.
            return undefined;
          })
        : undefined,
    ]);

    res.json({
      success: true,
      stats: { ...stats, ...(totalComments === undefined ? {} : { totalComments }) }
    });
  } catch (error) {
    console.error('Error getting engagement stats:', error);
    res.status(500).json({ error: 'Failed to get engagement stats' });
  }
});

router.post('/batch/:contentType', authenticateToken, engagementWriteLimit, async (req, res) => {
  const { contentType } = req.params;
  const ids = req.body?.contentIds;
  if (!Object.hasOwn(types, contentType) || !Array.isArray(ids) || ids.length > 100) {
    return res.status(400).json({ error: '每次最多查询 100 条有效内容。' });
  }
  const visible = [];
  try {
    // Bound fan-out and never expose activity on a parent which is now private.
    for (const id of new Set(ids)) {
      try {
        await parentAccess(req, types[contentType], id);
        visible.push(id);
      } catch (error) {
        if (![400, 403, 404].includes(error.status)) throw error;
      }
    }
    const engagements = visible.length
      ? await EngagementService.getUserEngagements(req.user.userId, contentType, visible) : {};
    return res.json({ success: true, engagements });
  } catch (error) { return deny(res, error); }
});

module.exports = router;
