const express = require('express');
const router = express.Router();
const Comment = require('../models/Comment');
const User = require('../models/User');
const { createUserNotification } = require('../utils/notificationPreferences');
const authenticate = require('../middleware/auth');
const { authenticateIfPresent } = require('../middleware/contentAccess');
const { createCommentLimit, interactionLimit } = require('../middleware/rateLimit');
const { authorizeParent } = require('../middleware/parentAccess');
const { getCommentFilter } = require('../utils/commentFilter');
const { authorFields, authorDto, isObjectId } = require('../utils/socialAccess');

const byContent = authorizeParent(({ params }) => ({
  type: params.articleId ? 'news' : (['news', 'event', 'resource', 'social'].includes(params.contentType) ? params.contentType : null),
  id: params.articleId || params.contentId,
}), { discussion: true });
const byComment = authorizeParent(({ params }) => ({ type: 'comment', id: params.commentId }));
const run = fn => async (req, res) => {
  try { await fn(req, res); }
  catch { res.status(503).json({ error: '评论服务暂不可用，请稍后重试。' }); }
};
const pageNumber = (value, fallback, max) => Math.min(max, Math.max(1, parseInt(value, 10) || fallback));
function view(row, req) {
  const value = row.toObject?.() || row;
  const { _id, contentId, contentType, articleId, text, createdAt, updatedAt,
    likeCount, parentCommentId, editedAt, isEdited } = value;
  return { _id, contentId, contentType, articleId, text, createdAt, updatedAt,
    likeCount, parentCommentId, editedAt, isEdited,
    userId: req.user ? authorDto(value.userId) : null,
    userHasLiked: !!req.user && !!value.likes?.some(id => String(id) === req.user.userId) };
}
function thread({ type, id }, parentCommentId = null) {
  // Old article-only rows must not make an unrelated modern comment readable.
  const base = getCommentFilter(id, type);
  if (type === 'news') return { status: 'active', parentCommentId, $or: [
    { ...base, $or: [{ articleId: null }, { articleId: id }] },
    { articleId: id, contentId: null, contentType: { $in: [null, 'news'] } },
  ] };
  return { ...base, articleId: null, parentCommentId };
}
const list = run(async (req, res) => {
  const replying = !!req.parent.comment;
  const page = pageNumber(req.query.page, 1, 10000);
  const limit = pageNumber(req.query.limit, replying ? 10 : 20, 100);
  const filter = thread(req.parent, req.parent.comment?._id);
  const sort = replying || req.query.sort === 'oldest' ? { createdAt: 1 }
    : req.query.sort === 'mostLiked' ? { likeCount: -1, createdAt: -1 } : { createdAt: -1 };
  const [items, total] = await Promise.all([
    Comment.find(filter).populate('userId', authorFields).sort(sort).skip((page - 1) * limit).limit(limit),
    Comment.countDocuments(filter),
  ]);
  const rows = items.map(item => view(item, req));
  if (req.params.articleId) {
    await Promise.all(rows.map(async row => {
      const replies = thread(req.parent, row._id);
      const result = await Comment.find(replies).populate('userId', authorFields).sort({ createdAt: 1 }).limit(5);
      row.replies = result.map(reply => view(reply, req));
      row.replyCount = await Comment.countDocuments(replies);
    }));
  }
  res.json({
    [replying ? 'replies' : 'comments']: rows,
    pagination: { currentPage: page, totalPages: Math.ceil(total / limit), hasMore: page * limit < total,
      [replying ? 'totalReplies' : 'totalComments']: total },
  });
});
router.get('/article/:articleId', authenticateIfPresent, byContent, list);
router.get('/:commentId/replies', authenticateIfPresent, byComment, list);
router.get('/:contentType/:contentId', authenticateIfPresent, byContent, list);
router.get('/:contentType/:contentId/count', authenticateIfPresent, byContent, run(async (req, res) => {
  const count = await Comment.countDocuments(thread(req.parent));
  res.json({ count, topLevelCount: count, totalCount: count });
}));

const textFor = body => typeof body?.content === 'string' ? body.content.trim() : '';
const create = run(async (req, res) => {
  const { type, id, item, Model } = req.parent;
  const userId = req.user.userId;
  const text = textFor(req.body);
  if (!text || text.length > 2000) return res.status(400).json({ error: '评论应为 1 至 2000 字。' });
  const parentCommentId = req.body.parentCommentId ?? req.body.parentComment ?? null;
  if (parentCommentId !== null && (!isObjectId(parentCommentId) ||
      !await Comment.exists({ ...thread(req.parent), _id: parentCommentId }))) {
    return res.status(404).json({ error: '找不到可回复的评论。' });
  }
  const comment = await Comment.create({
    text, userId, contentId: id, contentType: type, parentCommentId,
    articleId: type === 'news' ? id : undefined,
  });
  await User.findByIdAndUpdate(userId, { $inc: { 'socialStats.commentsPosted': 1 } });
  if (!parentCommentId) await Model.findByIdAndUpdate(id, { $inc: { comments: 1 } });
  const author = item.author || item.organizer || item.uploadedBy;
  const recipient = author?._id || author;
  if (recipient && String(recipient) !== userId) {
    const field = { news: 'article', resource: 'resource', social: 'post', event: 'event' }[type];
    await createUserNotification({ recipient, type: 'comment_reply', comment: comment._id, actor: userId, [field]: id });
  }
  if (type === 'news') require('../services/NewsCurationService').updateEngagementRanking(false).catch(() => {});
  await comment.populate('userId', authorFields);
  res.status(201).json(view(comment, req));
});
router.post('/article/:articleId', authenticate, createCommentLimit, byContent, create);
router.post('/:contentType/:contentId', authenticate, createCommentLimit, byContent, create);

function onlyAuthor(req, res, next) {
  if (String(req.parent.comment.userId) !== req.user.userId) return res.status(403).json({ error: '只能操作自己的评论。' });
  next();
}
router.put('/:commentId', authenticate, byComment, onlyAuthor, run(async (req, res) => {
  const text = textFor(req.body);
  if (!text || text.length > 2000) return res.status(400).json({ error: '评论应为 1 至 2000 字。' });
  const { comment } = req.parent;
  comment.text = text;
  comment.isEdited = true;
  comment.editedAt = new Date();
  await comment.save();
  await comment.populate('userId', authorFields);
  res.json(view(comment, req));
}));
router.delete('/:commentId', authenticate, byComment, onlyAuthor, run(async (req, res) => {
  const { comment, id, Model } = req.parent;
  const removed = await Comment.findOneAndDelete({ _id: comment._id, userId: req.user.userId, status: 'active' });
  if (!removed) return res.status(404).json({ error: '评论不存在。' });
  await Comment.deleteMany(thread(req.parent, comment._id));
  await User.findByIdAndUpdate(req.user.userId, { $inc: { 'socialStats.commentsPosted': -1 } });
  if (!comment.parentCommentId) await Model.updateOne({ _id: id, comments: { $gt: 0 } }, { $inc: { comments: -1 } });
  res.json({ success: true, message: 'Comment deleted successfully', deletedCommentId: comment._id });
}));
router.put('/:commentId/view', authenticate, interactionLimit, byComment, run(async (req, res) => {
  const row = await Comment.findOneAndUpdate({ _id: req.parent.comment._id, status: 'active' },
    { $inc: { views: 1 } }, { new: true });
  if (!row) return res.status(404).json({ error: '评论不存在。' });
  res.json({ views: row.views });
}));
module.exports = router;
