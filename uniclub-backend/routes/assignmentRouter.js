const express = require('express');
const multer = require('multer');
const { unlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const rateLimit = require('express-rate-limit');
const authenticate = require('../middleware/auth');
const { requireAdmin } = require('../middleware/admin');
const AssignmentService = require('../services/AssignmentService');
const { MIB } = require('../utils/assignmentPolicy');
const { fail } = require('../utils/quantificationPolicy');

function createRouters(service = new AssignmentService()) {
  const router = express.Router();
  const adminRouter = express.Router();
  router.use(authenticate);
  adminRouter.use(requireAdmin);
  const limit = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 12, keyGenerator: req => req.user.userId,
    standardHeaders: 'draft-7', legacyHeaders: false, message: { error: '上传请求过于频繁，请稍后重试。' },
  });
  let activeUploads = 0;

  router.get('/', async (req, res) => res.json(await service.list(req.user.userId)));
  router.get('/:id/download', async (req, res) => res.json(await service.download(req.params.id, req.user.userId)));
  router.delete('/:id/submission', async (req, res) => {
    await service.withdraw(req.params.id, req.user.userId, req.body);
    res.sendStatus(204);
  });
  router.post('/:id/submission', limit, async (req, res) => {
    const assignment = await service.assertCanSubmit(req.params.id, req.user.userId);
    if (!req.is('multipart/form-data')) fail(400, '请通过作业页面上传文件。');
    if (activeUploads >= 8) fail(503, '当前上传人数较多，请稍后重试。');
    activeUploads++;
    const upload = multer({
      dest: tmpdir(),
      // Busboy reports LIMIT_FILE_SIZE when reaching the limit. The extra
      // byte lets the service accept a file of exactly the configured size.
      limits: { fileSize: assignment.maxSizeMb * MIB + 1, files: 1, fields: 0, parts: 2 },
    }).single('file');
    try {
      await new Promise((resolve, reject) => upload(req, res, error => error ? reject(error) : resolve()));
      const submission = await service.submit(req.params.id, req.user.userId, req.file);
      res.status(201).json({ submission });
    } finally {
      if (req.file?.path) await unlink(req.file.path).catch(() => console.error('[assignments] temporary file cleanup failed'));
      activeUploads--;
    }
  });

  adminRouter.get('/', async (req, res) => res.json(await service.list(req.user.userId, true)));
  adminRouter.post('/', async (req, res) => res.status(201).json(await service.create(req.body, req.user.userId)));
  adminRouter.post('/:id/publish', async (req, res) => res.json({ assignment: await service.publish(req.params.id) }));
  adminRouter.get('/:id/submissions', async (req, res) => res.json(await service.submissions(req.params.id)));
  adminRouter.get('/:id/submissions/:rowId/download', async (req, res) => res.json(await service.download(req.params.id, req.user.userId, req.params.rowId)));
  adminRouter.delete('/:id', async (req, res) => { await service.delete(req.params.id, req.body); res.sendStatus(204); });

  const errors = (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof multer.MulterError || error.message === 'Unexpected end of form') {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? '文件超过本次作业的大小限制。' : '请一次上传一个作业文件。' });
    }
    if (!error.status) console.error('[assignments] request failed');
    res.status(error.status || 500).json({ error: error.status ? error.message : '作业服务暂不可用，请稍后重试。' });
  };
  router.use(errors);
  adminRouter.use(errors);
  return { router, adminRouter };
}

module.exports = { ...createRouters(), createRouters };
