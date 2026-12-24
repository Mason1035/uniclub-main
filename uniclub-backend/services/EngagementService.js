const UserEngagement = require('../models/UserEngagement');
const News = require('../models/News');
const SocialPost = require('../models/SocialPost');
const Event = require('../models/Event');
const Comment = require('../models/Comment');
const Resource = require('../models/Resource');
const User = require('../models/User');

class EngagementService {
  
  /**
   * Toggle user engagement (like, save, share) for any content type
   * @param {String} userId - User ID
   * @param {String} contentType - 'News', 'SocialPost', 'Event', 'Comment', 'Resource'
   * @param {String} contentId - Content ID
   * @param {String} action - 'like', 'save', 'share', 'view'
   * @param {Boolean} value - true to add, false to remove
   */
  static async toggleEngagement(userId, contentType, contentId, action, value = true) {
    try {
      const mongoose = require('mongoose');
      
      // Convert IDs to ObjectId if they're strings
      const userObjectId = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
      const contentObjectId = typeof contentId === 'string' ? new mongoose.Types.ObjectId(contentId) : contentId;
      
      // Find or create engagement record
      let engagement = await UserEngagement.findOneAndUpdate(
        { user: userObjectId, contentType, contentId: contentObjectId },
        { 
          user: userObjectId, 
          contentType, 
          contentId: contentObjectId,
          lastEngagedAt: new Date()
        },
        { upsert: true, new: true }
      );
      
      // Update specific engagement type
      const updateData = {};
      // Map action to correct schema field name
      const fieldName = action === 'like' ? 'liked' : 
                       action === 'save' ? 'saved' : 
                       action === 'share' ? 'shared' : 
                       action === 'view' ? 'viewed' : action;
      
      updateData[fieldName] = value;
      
      if (value) {
        updateData[`${action}At`] = new Date();
      } else {
        updateData[`${action}At`] = null;
      }
      
      engagement = await UserEngagement.findByIdAndUpdate(
        engagement._id,
        updateData,
        { new: true }
      );
      
      // Update counter in the content document
      await this.updateContentCounter(contentType, contentObjectId, action, value ? 1 : -1);
      
      // Update user stats if applicable
      if (action === 'like' && contentType === 'News') {
        await User.findByIdAndUpdate(userObjectId, {
          $inc: { 'socialStats.articlesLiked': value ? 1 : -1 }
        });
      } else if (action === 'save' && contentType === 'News') {
        await User.findByIdAndUpdate(userObjectId, {
          $inc: { 'socialStats.articlesSaved': value ? 1 : -1 }
        });
      }
      
      return engagement;
      
    } catch (error) {
      console.error('Error toggling engagement:', error);
      throw error;
    }
  }
  
  /**
   * Update engagement counters in content documents
   */
  static async updateContentCounter(contentType, contentId, action, increment) {
    try {
      const Model = this.getContentModel(contentType);
      const updateField = this.getCounterField(action, contentType);
      
      if (!updateField) return;
      
      const updateQuery = { $inc: {} };
      updateQuery.$inc[updateField] = increment;
      
      await Model.findByIdAndUpdate(contentId, updateQuery);
      
    } catch (error) {
      console.error('Error updating content counter:', error);
    }
  }
  
  /**
   * Get user's engagement for specific content
   */
  static async getUserEngagement(userId, contentType, contentId) {
    try {
      const mongoose = require('mongoose');
      
      // Convert IDs to ObjectId if they're strings
      const userObjectId = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
      const contentObjectId = typeof contentId === 'string' ? new mongoose.Types.ObjectId(contentId) : contentId;
      
      return await UserEngagement.findOne({
        user: userObjectId,
        contentType,
        contentId: contentObjectId
      });
    } catch (error) {
      console.error('Error getting user engagement:', error);
      return null;
    }
  }
  
  /**
   * Get user's engagement for multiple content items
   */
  static async getUserEngagements(userId, contentType, contentIds) {
    try {
      const mongoose = require('mongoose');
      
      // Convert IDs to ObjectId if they're strings
      const userObjectId = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
      const contentObjectIds = contentIds.map(id => 
        typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id
      );
      
      const engagements = await UserEngagement.find({
        user: userObjectId,
        contentType,
        contentId: { $in: contentObjectIds }
      });
      
      // Convert to map for easy lookup
      const engagementMap = {};
      engagements.forEach(eng => {
        engagementMap[eng.contentId.toString()] = eng;
      });
      
      return engagementMap;
    } catch (error) {
      console.error('Error getting user engagements:', error);
      return {};
    }
  }
  
  static getUserLikedContent(userId, type, page, limit) {
    return this.getMarked(userId, type, 'liked', page, limit);
  }

  static getUserSavedContent(userId, type, page, limit) {
    return this.getMarked(userId, type, 'saved', page, limit);
  }

  static async getMarked(userId, type, field, page = 1, limit = 20) {
    if (!['Resource', 'SocialPost', 'Event', 'News'].includes(type)) return [];
    const marks = await UserEngagement.find({ user: userId, contentType: type, [field]: true })
      .sort({ [field + 'At']: -1 }).skip((page - 1) * limit).limit(limit);
    if (!marks.length) return [];
    const { visiblePosts, postFields, authorFields, postDto } = require('../utils/socialAccess');
    let allowed;
    switch (type) {
      case 'SocialPost': allowed = await visiblePosts({ user: { userId } }); break;
      case 'Resource': allowed = { status: 'approved' }; break;
      case 'News': allowed = await require('../utils/dailyNewsVisibility').visibilityFilter(); break;
      case 'Event':
        await require('./ActivityService').activityService.account(userId);
        allowed = require('../utils/activityPolicy').publicFilter();
        break;
    }
    const query = this.getContentModel(type).find({
      $and: [{ _id: { $in: marks.map(mark => mark.contentId) } }, allowed],
    });
    if (type === 'Event') query.select('+mediaRefs').populate('organizer', 'name');
    if (type === 'Resource') query.populate('uploadedBy', 'name displayName');
    if (type === 'SocialPost') query.select(postFields).populate('author', authorFields).populate('mentions', 'name displayName');
    let rows = await query;
    if (type === 'SocialPost') rows = rows.map(postDto);
    if (type === 'Event') rows = await Promise.all(rows.map(row => require('../middleware/activityReadAccess').activityPreview(row, userId)));
    const byId = new Map(rows.map(row => [String(row._id), row]));
    return marks.map(mark => byId.get(String(mark.contentId))).filter(Boolean);
  }

  /**
   * Get engagement stats for content
   */
  static async getContentEngagementStats(contentType, contentId) {
    try {
      const mongoose = require('mongoose');
      
      // Convert contentId to ObjectId if it's a string
      const objectId = typeof contentId === 'string' ? new mongoose.Types.ObjectId(contentId) : contentId;
      
      console.log('🔍 Getting stats for:', { contentType, contentId, objectId });
      
      const stats = await UserEngagement.aggregate([
        { $match: { contentType, contentId: objectId } },
        {
          $group: {
            _id: null,
            totalLikes: { $sum: { $cond: ['$liked', 1, 0] } },
            totalSaves: { $sum: { $cond: ['$saved', 1, 0] } },
            totalShares: { $sum: { $cond: ['$shared', 1, 0] } },
            totalViews: { $sum: { $cond: ['$viewed', 1, 0] } }
          }
        }
      ]);
      
      console.log('📊 Stats result:', stats);
      
      return stats[0] || { totalLikes: 0, totalSaves: 0, totalShares: 0, totalViews: 0 };
    } catch (error) {
      console.error('Error getting content engagement stats:', error);
      return { totalLikes: 0, totalSaves: 0, totalShares: 0, totalViews: 0 };
    }
  }
  
  /**
   * Helper methods
   */
  static getContentModel(contentType) {
    switch (contentType) {
      case 'News': return News;
      case 'SocialPost': return SocialPost;
      case 'Event': return Event;
      case 'Comment': return Comment;
      case 'Resource': return Resource;
      default: throw new Error(`Unknown content type: ${contentType}`);
    }
  }
  
  static getCounterField(action, contentType = null) {
    // All models now use direct fields (like Resources)
    switch (action) {
      case 'like': return 'likes';
      case 'save': return 'saves';
      case 'share': return 'shares';
      case 'view': 
        // Only Resources have views
        return contentType === 'Resource' ? 'views' : null;
      case 'download': return 'downloadCount'; // Only for Resources
      case 'comment': return 'comments';
      default: return null;
    }
  }
}

module.exports = EngagementService; 