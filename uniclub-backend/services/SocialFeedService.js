const SocialPost = require('../models/SocialPost');
const Comment = require('../models/Comment');
const UserEngagement = require('../models/UserEngagement');
const { visiblePosts, authorFields, postFields, postDto, isObjectId } = require('../utils/socialAccess');

const bounded = (value, fallback, max) => Math.min(max, Math.max(1, parseInt(value, 10) || fallback));
const badFilter = () => Object.assign(new Error('动态筛选条件无效。'), { status: 400 });

// Query the current ACL on every request. Caching populated posts by viewer
// would disclose revoked follow relationships or old visibility settings.
async function list(req, mode = 'posts') {
  const { type, userId, hashtag, cursor, includeFollowing } = req.query;
  const page = bounded(req.query.page, 1, 10000);
  const limit = bounded(req.query.limit, 10, 100);
  const filter = await visiblePosts(req);
  const extra = {};
  if (type) {
    if (typeof type !== 'string') throw badFilter();
    extra.postType = type;
  }
  if (userId) {
    if (!isObjectId(userId)) throw badFilter();
    extra.author = userId;
  }
  if (hashtag) {
    if (typeof hashtag !== 'string' || hashtag.length > 100) throw badFilter();
    extra.hashtags = hashtag;
  }
  if (cursor) {
    if (typeof cursor !== 'string' || !Number.isFinite(Date.parse(cursor))) throw badFilter();
    extra.createdAt = { $lt: new Date(cursor) };
  }
  const algorithm = mode === 'suggested' ? 'engagement' :
    ['mixed', 'engagement'].includes(req.query.algorithm) ? req.query.algorithm : 'chronological';
  if (algorithm === 'mixed') extra.$or = [{ likes: { $gt: 0 } }, { comments: { $gt: 0 } }, { shares: { $gt: 0 } }];
  if (mode === 'feed' && includeFollowing === 'false') {
    extra.$nor = [{ visibility: 'friends', author: { $ne: req.user.userId } }];
  }
  if (mode === 'suggested') {
    const liked = await UserEngagement.find({ user: req.user.userId, contentType: 'SocialPost', liked: true })
      .select('contentId').sort({ likedAt: -1 }).limit(100).lean();
    const ids = liked.map(item => item.contentId);
    const tags = await SocialPost.distinct('hashtags', { $and: [filter, { _id: { $in: ids } }] });
    extra._id = { $nin: ids };
    extra.author = { $ne: req.user.userId };
    extra.hashtags = { $in: tags };
  }
  const query = { $and: [filter, extra] };
  const skip = cursor ? 0 : (page - 1) * limit;
  const sort = algorithm === 'engagement' ? { likes: -1, comments: -1, createdAt: -1, _id: -1 } : { createdAt: -1, _id: -1 };
  const [posts, total] = await Promise.all([
    SocialPost.find(query).select(postFields).populate('author', authorFields).populate('mentions', 'name displayName')
      .sort(sort).skip(skip).limit(limit).lean(),
    SocialPost.countDocuments(query),
  ]);
  const ids = posts.map(post => post._id);
  const [counts, marks] = await Promise.all([
    Comment.aggregate([
      { $match: { contentType: 'social', contentId: { $in: ids }, status: 'active', articleId: null } },
      { $group: { _id: '$contentId', count: { $sum: 1 } } },
    ]),
    UserEngagement.find({ user: req.user.userId, contentType: 'SocialPost', contentId: { $in: ids } })
      .select('contentId liked saved shared').lean(),
  ]);
  const count = new Map(counts.map(row => [String(row._id), row.count]));
  const interaction = new Map(marks.map(row => [String(row.contentId), row]));
  const results = posts.map(row => {
    const post = postDto(row);
    const mark = interaction.get(String(row._id));
    const counters = { likeCount: post.likes, shareCount: post.shares, saveCount: post.saves,
      commentCount: count.get(String(row._id)) || 0 };
    return { ...post, ...counters, engagement: { ...counters, views: 0 },
      userInteractions: { liked: !!mark?.liked, saved: !!mark?.saved, shared: !!mark?.shared } };
  });
  return { success: true, posts: results, pagination: {
    page, limit, total, pages: Math.ceil(total / limit), hasMore: skip + posts.length < total,
    nextCursor: posts.at(-1)?.createdAt || null, algorithm,
  } };
}
module.exports = { list };
