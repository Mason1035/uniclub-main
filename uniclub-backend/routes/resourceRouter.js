const { authenticateIfPresent, restrictStatusFilter, canReadContent } = require('../middleware/contentAccess');
const express = require('express');
const router = express.Router();
const Resource = require('../models/Resource');
const Comment = require('../models/Comment');
const UserEngagement = require('../models/UserEngagement');
const authenticateToken = require('../middleware/auth');
const { isStaffUser } = require('../middleware/admin');
const mongoose = require('mongoose');
const { resourceFields, pickFields } = require('../utils/contentPolicy');
const resourceStatuses = ['pending', 'approved', 'rejected', 'archived'];
const reviewFields = ['isApproved', 'approvedBy', 'approvedAt', 'isFeatured'];

// GET /api/resources - get all resources with filtering and pagination
router.get('/', restrictStatusFilter('approved'), async (req, res) => {
  try {
    const { 
      page = 1, 
      limit = 20, 
      status = 'approved',
      type,
      category,
      search,
      sortBy = 'downloadCount'
    } = req.query;
    
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    // Build match stage for aggregation
    const matchStage = { status };
    
    // Filter by type
    if (type && type !== 'All') {
      matchStage.type = type;
    }
    
    // Filter by category
    if (category && category !== 'All') {
      matchStage.category = category;
    }
    
    // Search in title and description
    if (search) {
      matchStage.$or = [
        { title: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
        { tags: { $in: [new RegExp(search, 'i')] } }
      ];
    }
    
    // Sort options
    let sortOptions = {};
    switch (sortBy) {
      case 'downloadCount':
        sortOptions = { downloadCount: -1 };
        break;
      case 'newest':
        sortOptions = { createdAt: -1 };
        break;
      case 'title':
        sortOptions = { title: 1 };
        break;
      default:
        sortOptions = { downloadCount: -1 };
    }
    
    const resources = await Resource.find(matchStage)
      .populate('uploadedBy', 'name displayName')
      .sort(sortOptions)
      .skip(skip)
      .limit(parseInt(limit));
    
    const total = await Resource.countDocuments(matchStage);
    
    // Get real-time comment counts for all resources
    const resourceIds = resources.map(resource => resource._id);
    const commentCounts = await Comment.aggregate([
      { 
        $match: { 
          contentType: 'resource',
          contentId: { $in: resourceIds }, 
          status: 'active' 
        } 
      },
      { $group: { _id: '$contentId', count: { $sum: 1 } } }
    ]);
    
    const commentCountMap = {};
    commentCounts.forEach(cc => {
      commentCountMap[cc._id.toString()] = cc.count;
    });
    
    // Transform resources to include comment counts
    const transformedResources = resources.map(resource => ({
      ...resource.toObject(),
      commentCount: commentCountMap[resource._id.toString()] || 0,
      discussionCount: commentCountMap[resource._id.toString()] || 0
    }));
    
    res.json({
      success: true,
      resources: transformedResources,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Error fetching resources:', error);
    res.status(500).json({ error: 'Failed to fetch resources', details: error.message });
  }
});

// GET /api/resources/stats/summary - get resource statistics
// NOTE: must be declared BEFORE '/:id', otherwise Express matches 'stats' as an id
// and the endpoint always answers 400 "Invalid resource ID".
router.get('/stats/summary', async (req, res) => {
  try {
    const totalResources = await Resource.countDocuments({ status: 'approved' });
    const totalDownloads = await Resource.aggregate([
      { $match: { status: 'approved' } },
      { $group: { _id: null, total: { $sum: '$downloadCount' } } }
    ]);
    
    const typeStats = await Resource.aggregate([
      { $match: { status: 'approved' } },
      { $group: { _id: '$type', count: { $sum: 1 } } }
    ]);
    
    const categoryStats = await Resource.aggregate([
      { $match: { status: 'approved' } },
      { $group: { _id: '$category', count: { $sum: 1 } } }
    ]);
    
    res.json({
      success: true,
      stats: {
        totalResources,
        totalDownloads: totalDownloads[0]?.total || 0,
        byType: typeStats,
        byCategory: categoryStats
      }
    });
  } catch (error) {
    console.error('Error fetching resource stats:', error);
    res.status(500).json({ error: 'Failed to fetch resource stats', details: error.message });
  }
});

// GET /api/resources/:id - get specific resource
router.get('/:id', authenticateIfPresent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid resource ID' });
    }
    
    const resource = await Resource.findById(req.params.id)
      .populate('uploadedBy', 'name displayName')
      .populate('approvedBy', 'name displayName');
    
    if (!resource || !(await canReadContent(req, resource, 'uploadedBy', 'approved'))) {
      return res.status(404).json({ error: 'Resource not found' });
    }
    
    // Note: View count is tracked separately when user actually views the content
    // (see POST /api/resources/:id/view endpoint)
    
    res.json({
      success: true,
      resource
    });
  } catch (error) {
    console.error('Error fetching resource:', error);
    res.status(500).json({ error: 'Failed to fetch resource', details: error.message });
  }
});

// POST /api/resources - create new resource (authenticated users only)
// Member submissions start as 'pending'; a content manager creating from the console can
// publish directly by sending status: 'approved'.
router.post('/', authenticateToken, async (req, res) => {
  try {
    const staff = await isStaffUser(req.user.userId);
    if (!staff && ((req.body.status !== undefined && req.body.status !== 'pending') ||
        reviewFields.some((field) => Object.hasOwn(req.body, field)))) {
      return res.status(403).json({ error: 'Only a content manager can set resource review fields' });
    }
    const status = staff ? (req.body.status ?? 'pending') : 'pending';
    if (!resourceStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid resource status' });
    }
    const resourceData = {
      ...pickFields(req.body, resourceFields),
      uploadedBy: req.user.userId,
      status,
      isApproved: status === 'approved',
      isFeatured: staff && status === 'approved' && req.body.isFeatured === true,
      ...(status === 'approved' && { approvedBy: req.user.userId, approvedAt: new Date() })
    };
    
    const resource = new Resource(resourceData);
    await resource.save();
    
    await resource.populate('uploadedBy', 'name displayName');
    
    res.status(201).json({
      success: true,
      resource
    });
  } catch (error) {
    console.error('Error creating resource:', error);
    res.status(500).json({ error: 'Failed to create resource', details: error.message });
  }
});

// PUT /api/resources/:id - update resource (uploader OR staff)
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid resource ID' });
    }
    
    const resource = await Resource.findById(req.params.id);
    if (!resource) {
      return res.status(404).json({ error: 'Resource not found' });
    }
    
    const staff = await isStaffUser(req.user.userId);
    const isUploader = resource.uploadedBy.toString() === req.user.userId;
    if (!isUploader && !staff) {
      return res.status(403).json({ error: 'Only the uploader or a content manager can update this resource' });
    }
    if (!staff && (Object.hasOwn(req.body, 'status') ||
        reviewFields.some((field) => Object.hasOwn(req.body, field)))) {
      return res.status(403).json({ error: 'Only a content manager can set resource review fields' });
    }
    const updates = pickFields(req.body, resourceFields);
    if (!Object.keys(updates).length && !Object.hasOwn(req.body, 'status') &&
        !(staff && Object.hasOwn(req.body, 'isFeatured'))) {
      return res.status(400).json({ error: 'No supported fields provided' });
    }
    // Any member edit must be reviewed again before becoming public.
    updates.status = staff ? (req.body.status ?? resource.status) : 'pending';
    if (!resourceStatuses.includes(updates.status)) {
      return res.status(400).json({ error: 'Invalid resource status' });
    }
    updates.isApproved = updates.status === 'approved';
    updates.isFeatured = updates.isApproved && staff &&
      (req.body.isFeatured === undefined ? resource.isFeatured === true : req.body.isFeatured === true);
    const update = { $set: updates };
    if (updates.isApproved && Object.hasOwn(req.body, 'status')) {
      updates.approvedBy = req.user.userId;
      updates.approvedAt = new Date();
    } else if (!updates.isApproved) {
      update.$unset = { approvedBy: '', approvedAt: '' };
    }
    const updatedResource = await Resource.findByIdAndUpdate(
      req.params.id,
      update,
      { new: true, runValidators: true }
    ).populate('uploadedBy', 'name displayName');
    
    res.json({
      success: true,
      resource: updatedResource
    });
  } catch (error) {
    console.error('Error updating resource:', error);
    res.status(500).json({ error: 'Failed to update resource', details: error.message });
  }
});

// DELETE /api/resources/:id - delete resource (uploader OR staff)
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid resource ID' });
    }
    
    const resource = await Resource.findById(req.params.id);
    if (!resource) {
      return res.status(404).json({ error: 'Resource not found' });
    }
    
    const isUploader = resource.uploadedBy.toString() === req.user.userId;
    if (!isUploader && !(await isStaffUser(req.user.userId))) {
      return res.status(403).json({ error: 'Only the uploader or a content manager can delete this resource' });
    }
    
    await Resource.findByIdAndDelete(req.params.id);
    await UserEngagement.deleteMany({ contentType: 'Resource', contentId: req.params.id });
    await Comment.deleteMany({ contentType: 'resource', contentId: req.params.id });
    
    res.json({
      success: true,
      message: 'Resource deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting resource:', error);
    res.status(500).json({ error: 'Failed to delete resource', details: error.message });
  }
});

// A valid ObjectId alone is never a reason to create a durable record.
const { authorizeParent } = require('../middleware/parentAccess');
const { engagementWriteLimit } = require('../middleware/rateLimit');
const allowRead = authorizeParent(req => ({ type: 'resource', id: req.params.id }));
for (const [action, field, counter, flag] of [
  ['view', 'viewed', 'views', 'newView'],
  ['download', 'downloaded', 'downloadCount', 'newDownload'],
]) {
  router.post('/:id/' + action, authenticateToken, engagementWriteLimit, allowRead, async (req, res) => {
    const { id, item } = req.parent;
    const key = { user: req.user.userId, contentType: 'Resource', contentId: id };
    try {
      // The unique compound index and the pre-update value make simultaneous
      // clicks by the same member count once.
      const now = new Date();
      const update = { $set: { [field]: true, [field + 'At']: now, lastEngagedAt: now } };
      let before;
      try {
        before = await UserEngagement.findOneAndUpdate(key, update, { upsert: true, new: false });
      } catch (error) {
        if (error.code !== 11000) throw error;
        before = await UserEngagement.findOneAndUpdate(key, update, { new: false });
        if (!before) throw error;
      }
      const first = !before?.[field];
      const filter = { _id: id, status: item.status };
      const resource = first
        ? await Resource.findOneAndUpdate(filter, { $inc: { [counter]: 1 } }, { new: true })
        : await Resource.findOne(filter).select(counter);
      if (!resource) {
        if (!await Resource.exists({ _id: id })) await UserEngagement.deleteOne(key);
        else if (first) await UserEngagement.updateOne({ ...key, [field + 'At']: now },
          { $unset: { [field + 'At']: 1 }, $set: { [field]: false } });
        return res.status(404).json({ error: '资源已下架或不可见。' });
      }
      return res.json({ success: true, [counter]: resource[counter], [flag]: first,
        message: first ? 'Count updated' : 'Already counted' });
    } catch {
      return res.status(503).json({ error: '暂时无法记录资源使用情况。' });
    }
  });
}

module.exports = router;
