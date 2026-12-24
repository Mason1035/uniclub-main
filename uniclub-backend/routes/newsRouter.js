const express = require('express');
const router = express.Router();
const News = require('../models/News');
const User = require('../models/User');
const Comment = require('../models/Comment');
const authenticateToken = require('../middleware/auth');
const requireAdmin = require('../middleware/admin');
const { requireStaff, isStaffUser } = require('../middleware/admin');
const { curationLimit, generalLimit } = require('../middleware/rateLimit');
const NewsCurationService = require('../services/NewsCurationService');
const WebPageFetcher = require('../services/WebPageFetcher');
const mongoose = require('mongoose');
const crypto = require('crypto');
const { runtime, publicNewsFilter, articleVisible } = require('../utils/dailyNewsVisibility');

// GET /api/news - Get all approved news (public)
router.get('/', async (req, res) => {
  try {
    const { category, page = 1, limit = 10 } = req.query;
    
    const state = await runtime();
    let filter = publicNewsFilter(state.activeBatchId);
    // The homepage prefers the latest successful Daily batch; ordinary news
    // lists still include manual articles alongside the active Daily batch.
    if (req.query.view === 'home' && state.activeBatchId) filter = {
      status: 'approved', publishedAt: { $lte: new Date() },
      origin: 'ai_daily', generationBatchId: state.activeBatchId,
    };
    
    if (category && category !== 'All') {
      filter.categories = category;
    }
    
    const news = await News.find(filter)
      .populate('author', 'name displayName')
      .sort(req.query.sort === 'latest' ? { publishedAt: -1, _id: -1 } : {
        isTrending: -1,     // Trending first
        isFeatured: -1,     // Then featured
        publishedAt: -1     // Then by publish date (newest first)
      })
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .lean();
    
    // Get comment counts for all articles (using modern contentId field)
    const articleIds = news.map(article => article._id);
    const commentCounts = await Comment.aggregate([
      { 
        $match: { 
          contentType: 'news',
          contentId: { $in: articleIds }, 
          status: 'active' 
        } 
      },
      { $group: { _id: '$contentId', count: { $sum: 1 } } }
    ]);
    
    const commentCountMap = {};
    commentCounts.forEach(cc => {
      commentCountMap[cc._id.toString()] = cc.count;
    });
    
    // Transform for frontend (match NewsCard props)
    const transformedNews = news.map(article => ({
      _id: article._id,
      title: article.title,
      excerpt: article.excerpt,
      content: article.content,
      source: article.source,
      originalAuthor: article.originalAuthor,
      originalUrl: article.originalUrl,
      timestamp: article.publishedAt,
      discussionCount: commentCountMap[article._id.toString()] || 0,
      imageUrl: article.imageUrl,
      isFeatured: article.isFeatured,
      isTrending: article.isTrending,
      category: article.categories[0] || 'General',
      engagement: {
        likes: article.likes || 0,
        saves: article.saves || 0,
        shares: article.shares || 0,
        comments: commentCountMap[article._id.toString()] || 0
      },
      summary: article.summary,
      origin: article.origin || 'manual',
      automationDate: article.automationDate,
      sourceReferences: article.sourceReferences || []
    }));
    
    res.json(transformedNews);
  } catch (error) {
    console.error('❌ Error fetching news:', error);
    res.status(500).json({ error: 'Failed to fetch news' });
  }
});

// GET /api/news/:id - Get single news article (public)
router.get('/:id', async (req, res) => {
  try {
    console.log('🔍 Fetching article with ID:', req.params.id);
    
    const news = await News.findById(req.params.id).lean();
    console.log('📰 Article found:', !!news);
    
    if (!news) {
      console.log('❌ Article not found in database');
      return res.status(404).json({ error: 'News article not found' });
    }
    
    console.log('📰 Article status:', news.status);
    if (!(await articleVisible(news))) {
      console.log('❌ Article not approved');
      return res.status(404).json({ error: 'News article not available' });
    }
    
    // No view tracking for news articles
    
    // Get comment count for this article (using modern contentId field)
    const commentCount = await Comment.countDocuments({ 
      contentType: 'news',
      contentId: req.params.id, 
      status: 'active' 
    });
    
    console.log('✅ Returning article successfully');
    console.log('📰 Publisher logo in response:', news.publisherLogo);
    console.log('📰 Source in response:', news.source);
    
    res.json({ 
      ...news, 
      summary: news.summary || { raw: news.excerpt, whyItMatters: null },
      publishedAt: news.publishedAt,
      categories: news.categories || [],
      engagement: {
        likes: news.likes || 0,
        saves: news.saves || 0,
        shares: news.shares || 0,
        comments: commentCount
      }
    });
  } catch (error) {
    console.error('❌ Error fetching news article:', error);
    res.status(500).json({ error: 'Failed to fetch news article', details: error.message });
  }
});

// POST /api/news - Create news (authenticated users only)
router.post('/', authenticateToken, async (req, res) => {
  try {
    const { title, excerpt, content, source, categories, imageUrl } = req.body;
    
    // Validation
    if (!title || !excerpt || !content || !source) {
      return res.status(400).json({ 
        error: 'Missing required fields',
        required: ['title', 'excerpt', 'content', 'source']
      });
    }
    
    const staff = await isStaffUser(req.user.userId);
    if (!staff && ((req.body.status !== undefined && req.body.status !== 'pending') ||
        ['isFeatured', 'isTrending', 'publishedAt'].some((field) => Object.hasOwn(req.body, field)))) {
      return res.status(403).json({ error: 'Only a content manager can approve or feature news' });
    }
    const status = staff ? (req.body.status ?? 'approved') : 'pending';
    if (!['draft', 'pending', 'approved', 'archived'].includes(status)) {
      return res.status(400).json({ error: 'Invalid news status' });
    }
    const news = new News({
      title,
      excerpt,
      content,
      source,
      categories: categories || [],
      imageUrl,
      author: req.user.userId,
      // sourceHash has a UNIQUE index. Curated articles supply their own hash;
      // manually authored articles must get one too, otherwise the second insert
      // collides on the shared `null` value.
      sourceHash:
        crypto
          .createHash('sha256')
          .update(`${title}|${source}|${req.user.userId}|${Date.now()}`)
          .digest('hex'),
      status,
      ...(status === 'approved' && { publishedAt: req.body.publishedAt || new Date() }),
      isFeatured: staff && status === 'approved' && req.body.isFeatured === true,
      isTrending: staff && status === 'approved' && req.body.isTrending === true,
      likes: 0,
      saves: 0,
      shares: 0,
      comments: 0
    });
    
    await news.save();
    await news.populate('author', 'name displayName');
    
    res.status(201).json({
      success: true,
      message: 'News article created successfully',
      news
    });
  } catch (error) {
    console.error('❌ Error creating news:', error);
    res.status(500).json({ error: 'Failed to create news article' });
  }
});

// PUT /api/news/:id - update an article (content managers, ClassHub console)
router.put('/:id', requireStaff, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid news ID' });
    }

    // Whitelist writable fields - never spread req.body into the update.
    const allowed = [
      'title', 'excerpt', 'content', 'source', 'categories', 'imageUrl',
      'status', 'isFeatured', 'isTrending', 'publishedAt', 'publisherLogo'
    ];
    const updates = {};
    allowed.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        updates[field] = req.body[field];
      }
    });

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No supported fields provided' });
    }

    const news = await News.findByIdAndUpdate(id, updates, { new: true, runValidators: true })
      .populate('author', 'name displayName');

    if (!news) {
      return res.status(404).json({ error: 'News article not found' });
    }

    res.json({ success: true, news });
  } catch (error) {
    console.error('❌ Error updating news:', error);
    res.status(500).json({ error: 'Failed to update news article', details: error.message });
  }
});

// DELETE /api/news/:id - delete an article (content managers, ClassHub console)
router.delete('/:id', requireStaff, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid news ID' });
    }

    const news = await News.findByIdAndDelete(id);
    if (!news) {
      return res.status(404).json({ error: 'News article not found' });
    }

    // Remove the article's discussion threads as well.
    await Comment.deleteMany({ contentType: 'news', contentId: id });

    res.json({ success: true, message: 'News article deleted successfully' });
  } catch (error) {
    console.error('❌ Error deleting news:', error);
    res.status(500).json({ error: 'Failed to delete news article', details: error.message });
  }
});

// PUT /api/news/:id/like - DEPRECATED - Use /api/engagement/like/News/:id instead
router.put('/:id/like', authenticateToken, async (req, res) => {
  console.warn('⚠️ DEPRECATED: /api/news/:id/like - Use /api/engagement/like/News/:id instead');
  res.status(410).json({
    deprecated: true,
    message: 'This endpoint is deprecated',
    use: `/api/engagement/like/News/${req.params.id}`,
    method: 'POST'
  });
});

// PUT /api/news/:id/save - DEPRECATED - Use /api/engagement/save/News/:id instead
router.put('/:id/save', authenticateToken, async (req, res) => {
  console.warn('⚠️ DEPRECATED: /api/news/:id/save - Use /api/engagement/save/News/:id instead');
  res.status(410).json({
    deprecated: true,
    message: 'This endpoint is deprecated',
    use: `/api/engagement/save/News/${req.params.id}`,
    method: 'POST'
  });
});

// POST /api/news/trigger-curation - Manually trigger news curation (admin only)
// Uses the shared requireAdmin middleware so the rule lives in exactly one place.
router.post('/trigger-curation', requireAdmin, curationLimit, async (req, res) => {
  // Retire the old Gemini importer: it had broad createdAt-based deletion.
  // Paid generation now requires the explicit confirmation in the shared admin
  // Daily News API, which also handles same-day regeneration safely.
  res.status(410).json({ error: '旧新闻采集入口已停用，请使用后台 AI 每日新闻。', code: 'CURATION_RETIRED', use: '/api/admin/ai/daily-news/run' });
});

// GET /api/news/:id/summary - Get AI summary of the article
// 需要登录并受全局限流约束才会触发生成；正文抓取改走 WebPageFetcher（safeWebUrl
// 逐跳校验、响应字节上限、不执行脚本不抓外链子资源），替代原先裸 axios + JSDOM
// resources:"usable" 的写法。
router.get('/:id/summary', authenticateToken, generalLimit, async (req, res) => {
  try {
    const news = await News.findById(req.params.id).lean();
    if (!news) {
      return res.status(404).json({ error: 'News article not found' });
    }
    if (!(await articleVisible(news))) return res.status(404).json({ error: 'News article not available' });
    if (!news.originalUrl) {
      return res.status(400).json({ error: 'No original URL for this article' });
    }

    // Return existing summary if available and not too old (24 hours)
    if (news.summary?.raw && news.summary?.lastUpdated) {
      const hoursSinceUpdate = (Date.now() - new Date(news.summary.lastUpdated).getTime()) / (1000 * 60 * 60);
      if (hoursSinceUpdate < 24) {
        return res.json({ 
          summary: news.summary.raw,
          structured: {
            keyPoints: news.summary.keyPoints || [],
            technicalDetails: news.summary.technicalDetails || '',
            industryImpact: news.summary.industryImpact || '',
            futureImplications: news.summary.futureImplications || '',
            quickTake: news.summary.quickTake || ''
          }
        });
      }
    }

    // 并发去重：同一篇文章同一时刻只跑一次"抓取+生成"，突发请求共享同一结果，
    // 不能再靠并发竞争把一次缓存未命中放大成多次 Gemini 调用。
    const result = await summarizeNewsArticle(req.params.id, news.originalUrl);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ summary: result.summary, structured: result.structured });
  } catch (error) {
    console.error('Error serving news summary:', error.message);
    res.status(500).json({ error: 'Failed to generate summary' });
  }
});

const summaryFetcher = new WebPageFetcher();
const summaryInflight = new Map();

async function generateNewsSummary(articleId, originalUrl) {
  const page = await summaryFetcher.fetchPage(originalUrl, { timeoutMs: 10000 });
  const articleText = page.text || '';
  if (articleText.length < 200) {
    return { ok: false, status: 400, error: 'Could not extract enough content from the original article.' };
  }

  const { generateText } = require('../utils/geminiClient');
  const prompt = `You are an AI news summarizer for a university AI club. Please analyze and summarize the following news article in a structured format that includes:

1. Key Points (3-5 bullet points)
2. Technical Details (if applicable)
3. Industry Impact
4. Future Implications
5. Quick Take (one sentence summary)

Use clear, concise language and focus on the most important aspects. Do not hallucinate or add information not present in the article.

ARTICLE:
${articleText}`;

  const summary = await generateText(prompt, {
    maxTokens: 1024,
    temperature: 0.3,
  });
  if (!summary) {
    return { ok: false, status: 500, error: 'Failed to summarize article' };
  }

  const structured = parseStructuredSummary(summary);
  await News.findByIdAndUpdate(articleId, {
    summary: {
      raw: summary,
      ...structured,
      lastUpdated: new Date()
    }
  });
  return { ok: true, summary, structured };
}

function summarizeNewsArticle(articleId, originalUrl) {
  if (!summaryInflight.has(articleId)) {
    const shared = generateNewsSummary(articleId, originalUrl)
      .catch((error) => {
        // WebPageFetcher 抛出的 AiError 自带面向用户的中文消息与 status，可安全
        // 返回；其余内部错误只回通用文案，不向调用方泄露细节。
        if (error?.code) return { ok: false, status: error.status || 502, error: error.message };
        return { ok: false, status: 500, error: 'Failed to summarize article' };
      })
      .finally(() => summaryInflight.delete(articleId));
    summaryInflight.set(articleId, shared);
  }
  return summaryInflight.get(articleId);
}

// Helper function to parse structured summary
function parseStructuredSummary(summary) {
  const sections = {
    keyPoints: [],
    technicalDetails: '',
    industryImpact: '',
    futureImplications: '',
    quickTake: ''
  };

  try {
    // Split into sections
    const lines = summary.split('\n');
    let currentSection = '';
    
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      
      // Check for section headers
      if (trimmed.toLowerCase().includes('key points')) {
        currentSection = 'keyPoints';
        continue;
      } else if (trimmed.toLowerCase().includes('technical details')) {
        currentSection = 'technicalDetails';
        continue;
      } else if (trimmed.toLowerCase().includes('industry impact')) {
        currentSection = 'industryImpact';
        continue;
      } else if (trimmed.toLowerCase().includes('future implications')) {
        currentSection = 'futureImplications';
        continue;
      } else if (trimmed.toLowerCase().includes('quick take')) {
        currentSection = 'quickTake';
        continue;
      }
      
      // Add content to appropriate section
      if (currentSection === 'keyPoints' && (trimmed.startsWith('-') || trimmed.startsWith('•'))) {
        sections.keyPoints.push(trimmed.replace(/^[-•]\s*/, ''));
      } else if (currentSection) {
        sections[currentSection] += (sections[currentSection] ? '\n' : '') + trimmed;
      }
    }
    
    // Clean up sections
    sections.technicalDetails = sections.technicalDetails.trim();
    sections.industryImpact = sections.industryImpact.trim();
    sections.futureImplications = sections.futureImplications.trim();
    sections.quickTake = sections.quickTake.trim();
    
  } catch (error) {
    console.error('Error parsing structured summary:', error);
  }
  
  return sections;
}

module.exports = router;
