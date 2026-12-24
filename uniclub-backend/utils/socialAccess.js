const { currentMember } = require('./membership');
const Follow = require('../models/Follow');
const SocialPost = require('../models/SocialPost');

const isObjectId = value => typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);
const authorFields = 'name displayName profile.avatar.contentType';
const postFields = 'author content createdAt updatedAt media imageUrl hashtags mentions postType poll.question poll.options.text poll.options.votes poll.expiresAt poll.allowMultipleVotes projectData likes shares saves comments visibility allowComments allowShares isEdited editedAt isPinned';
function socialVisibility(userId, enrolled, followingIds = []) {
  if (!userId || !enrolled) return { _id: { $in: [] } };
  return { status: 'active', $or: [
    { author: userId }, { visibility: 'public' }, { visibility: 'club-members' },
    { visibility: 'friends', author: { $in: followingIds } },
  ] };
}
async function visiblePosts(req) {
  if (!await currentMember(req)) return socialVisibility(null, false);
  if (!req.followingIds) {
    req.followingIds = Follow.distinct('followingId', { followerId: req.user.userId, status: 'accepted' });
  }
  return socialVisibility(req.user.userId, true, await req.followingIds);
}
async function readPost(req, id) {
  if (!isObjectId(id) || !await currentMember(req)) return null;
  return SocialPost.findOne({ _id: id, ...await visiblePosts(req) })
    .select(postFields).populate('author', authorFields).populate('mentions', 'name displayName').lean();
}
function authorDto(value) {
  if (!value?._id) return null;
  return { _id: value._id, name: value.displayName || value.name,
    ...(value.profile?.avatar?.contentType ? { avatarUrl: '/api/users/avatar/' + value._id } : {}) };
}
const safeName = value => typeof value === 'string' && /^(image|video)-[a-f0-9-]{8,96}\.(jpe?g|png|webp|gif|mp4|mov|webm|og[gv])$/i.test(value);
function mediaName(item) {
  if (safeName(item?.filename)) return item.filename;
  const match = typeof item?.url === 'string' && item.url.match(/\/uploads\/social\/([^/?#]+)$/);
  return match && safeName(match[1]) ? match[1] : null;
}
const mediaPath = (postId, filename) => '/api/social/media/' + postId + '/' + filename;
function postDto(value) {
  const post = value.toObject?.() || value;
  const media = (post.media || []).flatMap(item => {
    const filename = mediaName(item);
    return filename ? [{ type: item.type, url: mediaPath(post._id, filename), size: item.size,
      altText: item.altText, duration: item.duration }] : [];
  });
  const legacy = mediaName({ url: post.imageUrl });
  const poll = post.poll?.question ? { question: post.poll.question, expiresAt: post.poll.expiresAt,
    allowMultipleVotes: post.poll.allowMultipleVotes,
    options: (post.poll.options || []).map(({ _id, text, votes }) => ({ _id, text, votes })) } : undefined;
  return {
    _id: post._id, content: post.content, createdAt: post.createdAt, updatedAt: post.updatedAt,
    author: authorDto(post.author), media, imageUrl: legacy ? mediaPath(post._id, legacy) : undefined,
    hashtags: post.hashtags, mentions: (post.mentions || []).map(authorDto).filter(Boolean),
    postType: post.postType, poll, projectData: post.projectData, visibility: post.visibility,
    allowComments: post.allowComments, allowShares: post.allowShares, isEdited: post.isEdited,
    editedAt: post.editedAt, isPinned: post.isPinned, likes: post.likes || 0, shares: post.shares || 0,
    saves: post.saves || 0, comments: post.comments || 0,
  };
}
module.exports = { socialVisibility, visiblePosts, readPost, authorFields, authorDto, postFields,
  postDto, mediaName, mediaPath, safeName, isObjectId };
