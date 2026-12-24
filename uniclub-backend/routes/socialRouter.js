const express = require('express');
const rateLimit = require('express-rate-limit');
const SocialPost = require('../models/SocialPost');
const SocialComment = require('../models/SocialComment');
const Comment = require('../models/Comment');
const Follow = require('../models/Follow');
const User = require('../models/User');
const feed = require('../services/SocialFeedService');
const store = require('../services/SocialMediaStore');
const { failure } = store;
const authenticate = require('../middleware/auth');
const { createPostLimit, createCommentLimit, followLimit } = require('../middleware/rateLimit');
const { validateContent, sanitizeContent } = require('../middleware/contentValidation');
const { checkPostPrivacy, checkUserProfilePrivacy, requireClubMembership, blockUnauthorizedActions } = require('../middleware/privacy');
const { createSocialUpload } = require('../middleware/socialUpload');
const { postDto, authorDto, authorFields, mediaName, mediaPath, readPost, isObjectId } = require('../utils/socialAccess');

const router = express.Router();
const receiveMedia = createSocialUpload({ uploadsDir: store.uploadsDir });
const accountLimit = rateLimit({ windowMs: 60000, max: 5, keyGenerator: req => req.user.userId,
  standardHeaders: true, legacyHeaders: false, message: { error: '发布或编辑过于频繁，请稍后重试。' } });
const run = fn => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (error) {
    await req.discardStage?.();
    if (res.headersSent || res.destroyed) return;
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ error: '请检查动态内容和附件格式。' });
    }
    const status = [400, 403, 404, 409, 413, 429, 507].includes(error.status) ? error.status : 503;
    if (status === 503) console.error('SOCIAL_REQUEST_FAILED', error.name);
    res.status(status).json({ error: status === 503 ? '动态暂时不可用，请稍后再试。' : error.message });
  }
};
const bounded = (v, def, max) => Math.min(max, Math.max(1, parseInt(v, 10) || def));
const parse = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { throw failure(400, '附加信息的格式不正确。'); }
};
function references(value, predicate = isObjectId) {
  const items = parse(value || []);
  if (!Array.isArray(items) || items.length > 50 || !items.every(predicate)) throw failure(400, '引用信息无效。');
  return items;
}

router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.get('/media/:id/:filename', authenticate.media, requireClubMembership, run(async (req, res) => {
  req.post = await readPost(req, req.params.id);
  if (!req.post) return res.sendStatus(404);
  return store.serve(req, res);
}));

router.use(authenticate, requireClubMembership);
for (const mode of ['posts', 'feed', 'suggested']) {
  router.get('/' + mode, run(async (req, res) => res.json(await feed.list(req, mode))));
}
const own = run(async (req, _res, next) => {
  const id = req.params.id;
  const author = req.user.userId;
  if (!isObjectId(id)) throw failure(400, '动态编号无效。');
  req.original = await SocialPost.findOne({ _id: id, status: 'active', author }).lean();
  if (!req.original) throw failure(404, '动态不存在或不可编辑。');
  req.matchPost = { _id: id, author, status: 'active', __v: req.original.__v ?? { $exists: false } };
  return next();
});

// Check membership and ownership before multipart parsing, including edits.
// Both routes share IP, subject, concurrent-stream and durable-byte budgets.
const upload = [createPostLimit, accountLimit, store.uploadSlot, receiveMedia, sanitizeContent, validateContent];
const savePost = run(async (req, res) => {
  const old = req.original;
  const body = req.body || {};
  const content = body.content ?? old?.content;
  if (typeof content !== 'string' || !content.trim()) throw failure(400, '请填写动态内容。');
  const drop = references(body.imagesToDelete, value => typeof value === 'string');
  const removed = [];
  const media = (old?.media || []).filter(item => {
    const name = mediaName(item);
    if (!drop.includes(item.url) && !(name && drop.includes(mediaPath(old._id, name)))) return true;
    if (name) removed.push(name);
    return false;
  });
  for (const file of req.files || []) {
    media.push({ type: file.mimetype.startsWith('image/') ? 'image' : 'video', size: file.size,
      filename: file.filename, url: '/uploads/social/' + file.filename });
  }
  if (media.length > 5) throw failure(400, '一条动态最多保留 5 个附件。');
  const data = { content, media, postType: body.postType || old?.postType || 'text',
    visibility: body.visibility || old?.visibility || 'club-members' };
  if (typeof data.visibility !== 'string' || typeof data.postType !== 'string') throw failure(400, '动态类型或范围无效。');
  for (const key of ['allowComments', 'allowShares']) {
    if (body[key] !== undefined) data[key] = body[key] === true || body[key] === 'true';
  }
  if (body.mentions) data.mentions = references(body.mentions);
  if (!old && body.projectData) data.projectData = parse(body.projectData);
  if (!old && body.pollData) data.poll = parse(body.pollData);
  const row = await store.publish(req, removed, async () => {
    if (!old) return SocialPost.create({ ...data, author: req.user.userId });
    return SocialPost.findOneAndUpdate(req.matchPost, {
      $set: { ...data, isEdited: true, editedAt: new Date() }, $inc: { __v: 1 },
    }, { new: true, runValidators: true });
  });
  if (!row) throw failure(409, '动态已变更，请刷新后重试。');
  if (!old) await User.updateOne({ _id: req.user.userId }, { $inc: { 'socialStats.postsCreated': 1 } })
    .catch(() => console.warn('SOCIAL_STATS_UPDATE_FAILED'));
  await row.populate([{ path: 'author', select: authorFields }, { path: 'mentions', select: 'name displayName' }]);
  res.status(old ? 200 : 201).json({ success: true, post: postDto(row) });
});
router.post('/posts', ...upload, savePost);
router.put('/posts/:id', own, ...upload, savePost);
router.delete('/posts/:id', own, run(async (req, res) => {
  const result = await store.publish(req, store.filenames(req.original), () =>
    SocialPost.findOneAndUpdate(req.matchPost, {
      $set: { status: 'deleted', media: [] }, $unset: { imageUrl: 1 }, $inc: { __v: 1 },
    }));
  if (!result) throw failure(409, '动态已变更，请刷新后重试。');
  res.json({ success: true, message: 'Post deleted successfully' });
}));
router.get('/posts/:id', checkPostPrivacy, run(async (req, res) => {
  const rows = await Comment.find({ contentType: 'social', contentId: req.params.id,
    articleId: null, parentCommentId: null, status: 'active' })
    .select('userId text createdAt updatedAt contentType contentId isEdited likeCount')
    .populate('userId', authorFields).sort({ createdAt: -1 }).limit(20).lean();
  res.json({ success: true, post: req.post, comments: rows.map(row => ({ ...row, userId: authorDto(row.userId) })) });
}));
for (const action of ['like', 'save', 'share', 'view']) {
  router[action === 'view' ? 'put' : 'post']('/posts/:id/' + action, (req, res) => {
    res.status(410).json({ deprecated: true, use: '/api/engagement/' + action + '/SocialPost/' + req.params.id, method: 'POST' });
  });
}

// Older clients use a separate discussion collection. Apply the same post ACL
// and never accept a reply reference from another post.
const commentDTO = row => ({
  _id: row._id, postId: row.postId, author: authorDto(row.author), content: row.content,
  createdAt: row.createdAt, updatedAt: row.updatedAt, parentCommentId: row.parentCommentId, depth: row.depth,
  mentions: row.mentions.map(authorDto).filter(Boolean), engagement: row.engagement, allowReplies: row.allowReplies,
});
async function legacyParent(postId, id) {
  if (id == null) return null;
  const parent = isObjectId(id) && await SocialComment.findOne({ _id: id, postId, status: 'active' });
  if (!parent) throw failure(404, '找不到原评论。');
  return parent;
}
router.get('/posts/:id/comments', checkPostPrivacy, run(async (req, res) => {
  const postId = req.params.id;
  const parent = await legacyParent(postId, req.query.parentId);
  const page = bounded(req.query.page, 1, 10000);
  const limit = bounded(req.query.limit, 20, 100);
  const skip = (page - 1) * limit;
  const filter = { postId, status: 'active', parentCommentId: parent?._id || null };
  const rows = await SocialComment.find(filter).populate('author', authorFields).populate('mentions', 'name displayName')
    .sort({ createdAt: -1 }).skip(skip).limit(limit);
  const comments = await Promise.all(rows.map(async row => ({ ...commentDTO(row),
    replyCount: await SocialComment.countDocuments({ postId, status: 'active', parentCommentId: row._id }) })));
  const total = await SocialComment.countDocuments(filter);
  res.json({ success: true, comments, pagination: { page, limit, total, hasMore: skip + rows.length < total } });
}));
router.post('/posts/:id/comments', createCommentLimit, checkPostPrivacy, sanitizeContent, validateContent, run(async (req, res) => {
  if (req.post.allowComments === false) throw failure(403, '此动态不允许评论。');
  const { content, parentCommentId, mentions } = req.body || {};
  if (!content?.trim()) throw failure(400, '请填写评论内容。');
  const postId = req.params.id;
  const parent = await legacyParent(postId, parentCommentId);
  if (parent && (parent.allowReplies === false || parent.depth >= 5)) throw failure(403, '此评论不允许继续回复。');
  const row = await SocialComment.create({ content, postId, author: req.user.userId, mentions: references(mentions),
    parentCommentId: parent?._id || null, depth: parent ? parent.depth + 1 : 0 });
  await row.populate([{ path: 'author', select: authorFields }, { path: 'mentions', select: 'name displayName' }]);
  await SocialPost.updateOne({ _id: postId }, { $inc: { comments: 1 } });
  await User.updateOne({ _id: req.user.userId }, { $inc: { 'socialStats.commentsPosted': 1 } });
  res.status(201).json({ success: true, comment: commentDTO(row) });
}));
router.delete('/comments/:id', run(async (req, res) => {
  const filter = { _id: req.params.id, author: req.user.userId, status: 'active' };
  const row = isObjectId(req.params.id) && await SocialComment.findOne(filter);
  if (!row || !await readPost(req, String(row.postId))) throw failure(404, '评论不存在或不可见。');
  if (await SocialComment.findOneAndUpdate(filter, { $set: { status: 'deleted' } })) {
    await SocialPost.updateOne({ _id: row.postId, comments: { $gt: 0 } }, { $inc: { comments: -1 } });
  }
  res.json({ success: true, message: 'Comment deleted successfully' });
}));

router.post('/follow/:userId', followLimit, blockUnauthorizedActions, run(async (req, res) => {
  const followerId = req.user.userId;
  const followingId = req.params.userId;
  if (followerId === followingId) throw failure(400, '不能关注自己。');
  const user = await User.findById(followingId).select('settings.profileVisibility');
  if (!user) throw failure(404, '找不到此用户。');
  const key = { followerId, followingId };
  const current = await Follow.findOne(key);
  if (current) {
    await Follow.deleteOne({ ...key, _id: current._id, status: { $ne: 'blocked' } });
    return res.json({ success: true, following: false, status: 'unfollowed' });
  }
  const row = await Follow.create({ ...key, status: user.settings?.profileVisibility === 'private' ? 'pending' : 'accepted' });
  res.json({ success: true, following: row.status === 'accepted', status: row.status });
}));
for (const [mode, target, field] of [['followers', 'followingId', 'followerId'], ['following', 'followerId', 'followingId']]) {
  router.get('/users/:userId/' + mode, checkUserProfilePrivacy, run(async (req, res) => {
    const page = bounded(req.query.page, 1, 10000);
    const limit = bounded(req.query.limit, 20, 100);
    const skip = (page - 1) * limit;
    const key = { [target]: req.params.userId, status: 'accepted' };
    const rows = await Follow.find(key).populate(field, authorFields).sort({ createdAt: -1 }).skip(skip).limit(limit);
    const total = await Follow.countDocuments(key);
    res.json({ success: true, [mode]: rows.map(row => authorDto(row[field])).filter(Boolean),
      pagination: { page, limit, total, hasMore: skip + rows.length < total } });
  }));
}

module.exports = router;
