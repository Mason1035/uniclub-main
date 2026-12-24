const express = require('express');
const router = express.Router();
const ContentCurationService = require('../services/ContentCurationService');
const requireAdmin = require('../middleware/admin');
const { optional: activityReader } = require('../middleware/activityReadAccess').createActivityReadAccess();
const { activityPreview } = require('../middleware/activityReadAccess');
const { curationLimit } = require('../middleware/rateLimit');

// GET /api/curation/homepage - Get curated content for homepage (top 3 per category)
router.get('/homepage', activityReader, async (req, res) => {
  try {
    console.log('🏠 API: Fetching curated homepage content...');
    const homepageContent = await ContentCurationService.getHomepageContent({
      includeActivities: req.canReadActivities === true,
      includeSocial: await require('../utils/membership').currentMember(req),
    });
    homepageContent.events = await Promise.all(homepageContent.events.map(row => activityPreview(row, req.user?.userId)));
    
    console.log('🏠 API: Homepage content retrieved:', {
      news: homepageContent.news.length,
      events: homepageContent.events.length,
      social: homepageContent.social.length
    });
    
    res.json({
      success: true,
      data: homepageContent
    });
  } catch (error) {
    console.error('❌ API: Error fetching homepage content:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch homepage content',
      message: error.message
    });
  }
});

// GET /api/curation/featured - Get featured content (#1 per category)
router.get('/featured', activityReader, async (req, res) => {
  try {
    console.log('🌟 API: Fetching featured content...');
    const featuredContent = await ContentCurationService.getFeaturedContent({ includeActivities: req.canReadActivities === true });
    featuredContent.events = await Promise.all(featuredContent.events.map(row => activityPreview(row, req.user?.userId)));
    
    console.log('🌟 API: Featured content retrieved:', {
      news: featuredContent.news ? featuredContent.news.title : 'none',
      event: featuredContent.event ? featuredContent.event.title : 'none',
      social: featuredContent.social ? featuredContent.social.title : 'none'
    });
    
    res.json({
      success: true,
      data: featuredContent
    });
  } catch (error) {
    console.error('❌ API: Error fetching featured content:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch featured content',
      message: error.message
    });
  }
});

// POST /api/curation/run - Manually trigger content curation
router.post('/run', requireAdmin, curationLimit, async (req, res) => {
  try {
    console.log('🚀 API: Manual content curation triggered...');
    const rankedContent = await ContentCurationService.curateFeaturedContent();
    
    console.log('🚀 API: Content curation completed');
    
    res.json({
      success: true,
      message: 'Content curation completed successfully',
      data: rankedContent
    });
  } catch (error) {
    console.error('❌ API: Error running content curation:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to run content curation',
      message: error.message
    });
  }
});

// POST /api/curation/test - Test the entire curation system
// 管理员专用：这个接口会真的调用 Gemini，原实现无鉴权，任何人可刷（会烧额度）。
router.post('/test', requireAdmin, curationLimit, async (req, res) => {
  try {
    console.log('🧪 API: Testing curation system...');
    const testResults = await ContentCurationService.testCuration();
    
    console.log('🧪 API: Curation test completed');
    
    res.json({
      success: true,
      message: 'Curation system test completed',
      data: testResults
    });
  } catch (error) {
    console.error('❌ API: Error testing curation system:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to test curation system',
      message: error.message
    });
  }
});

module.exports = router; 