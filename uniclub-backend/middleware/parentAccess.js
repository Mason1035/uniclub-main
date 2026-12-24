const { isObjectId, readPost } = require('../utils/socialAccess');
const { articleVisible } = require('../utils/dailyNewsVisibility');
const { canReadContent } = require('./contentAccess');
const { currentMember } = require('../utils/membership');
const News = require('../models/News');
const Event = require('../models/Event');
const SocialPost = require('../models/SocialPost');
const Resource = require('../models/Resource');
const Comment = require('../models/Comment');

const types = Object.freeze({ News: 'news', Event: 'event', Resource: 'resource', SocialPost: 'social', Comment: 'comment' });
const invalid = () => Object.assign(new Error('无效的内容编号或类型。'), { status: 400 });
const missing = () => Object.assign(new Error('内容不存在或不可见。'), { status: 404 });
const login = () => Object.assign(new Error('请先登录。'), { status: 401 });

// Fetch only the fields needed for authorization. Never serialize a parent
// (especially an activity registration ledger) in a discussion response.
async function parentAccess(req, type, id, { discussion = false } = {}) {
  if (!isObjectId(id)) throw invalid();
  const userId = req.user?.userId;
  let item, Model;
  switch (type) {
    case 'comment': {
      const comment = await Comment.findById(id);
      if (!comment || comment.status !== 'active') throw missing();
      const parent = commentParent(comment);
      const result = await parentAccess(req, parent.type, parent.id, { discussion: true });
      return { ...result, comment };
    }
    case 'news':
      Model = News;
      item = await News.findById(id).select('author status publishedAt origin generationBatchId automationCommittedAt').lean();
      if (!await articleVisible(item)) throw missing();
      break;
    case 'resource':
      Model = Resource;
      item = await Resource.findById(id).select('uploadedBy status views downloadCount').lean();
      if (!item || !await canReadContent(req, item, 'uploadedBy', 'approved') ||
          (discussion && item.status !== 'approved')) throw missing();
      break;
    case 'event':
      if (!userId) throw login();
      Model = Event;
      item = await require('../services/ActivityService').activityService.readableEvent(id, userId);
      if (!item || item.deletedAt || !['published', 'completed', 'archived'].includes(item.status)) throw missing();
      break;
    case 'social':
      if (!userId) throw login();
      if (!await currentMember(req)) throw missing();
      Model = SocialPost;
      item = await readPost(req, id);
      if (!item || (discussion && req.method === 'POST' && item.allowComments === false)) throw missing();
      break;
    default: throw invalid();
  }
  return { item, Model, type, id };
}
function commentParent(comment) {
  const type = comment.contentType || (comment.articleId ? 'news' : '');
  const id = String(comment.contentId || comment.articleId || '');
  if (!['news', 'event', 'resource', 'social'].includes(type) || !isObjectId(id) ||
      (comment.articleId && (type !== 'news' || id !== String(comment.articleId)))) throw missing();
  return { type, id };
}
function deny(res, error) {
  const status = [400, 401, 403, 404].includes(error.status) ? error.status : 503;
  return res.status(status).json({ error: status === 503 ? '暂时无法核实内容权限。' : error.message });
}
function authorizeParent(getReference, options) {
  return async (req, res, next) => {
    try {
      const { type, id } = getReference(req);
      req.parent = await parentAccess(req, type, id, options);
    } catch (error) { return deny(res, error); }
    return next();
  };
}
module.exports = { authorizeParent, parentAccess, types, deny };
