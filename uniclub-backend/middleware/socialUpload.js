const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const multer = require('multer');
const sharp = require('sharp');

const MiB = 1024 * 1024;
const MAX_BODY = 251 * MiB;
const MAX_PIXELS = 24_000_000;
const formats = {
  jpg: ['image/jpeg', 'jpeg'], jpeg: ['image/jpeg', 'jpeg'], png: ['image/png', 'png'],
  webp: ['image/webp', 'webp'], gif: ['image/gif', 'gif'],
  mp4: ['video/mp4', 'mp4'], mov: ['video/quicktime', 'mov'],
  webm: ['video/webm', 'webm'], ogg: ['video/ogg', 'ogg'], ogv: ['video/ogg', 'ogg'],
};
const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });
function formatFor(filename, mime) {
  const ext = path.extname(filename).slice(1).toLowerCase();
  const type = Object.hasOwn(formats, ext) ? formats[ext] : null;
  if (!type || (mime && type[0] !== (mime === 'image/jpg' ? 'image/jpeg' : mime))) {
    throw problem('INVALID_FILE_TYPE');
  }
  return type;
}
async function videoMatches(file, format) {
  const fd = await fs.open(file, 'r');
  try {
    const bytes = Buffer.alloc(4096);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    if (bytesRead < 24) return false;
    const head = bytes.subarray(0, bytesRead);
    if (format === 'webm') return head.readUInt32BE() === 0x1a45dfa3 &&
      head.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]));
    if (format === 'ogg') return head.toString('latin1', 0, 5) === 'OggS\0' &&
      head.includes(Buffer.from('\x80theora', 'latin1'));
    const size = head.readUInt32BE();
    if (head.toString('latin1', 4, 8) !== 'ftyp' || size < 16 || size > bytesRead || size % 4) return false;
    const brand = head.toString('latin1', 8, 12);
    return format === 'mov' ? brand === 'qt  ' : /^(isom|iso[2-9]|mp4[12]|avc1|dash|M4V |MSNV|F4V )$/.test(brand);
  } finally { await fd.close(); }
}

// Never trust a browser-supplied suffix, MIME, or a legacy database filename.
// Re-encoding new images removes embedded metadata and trailing content.
async function verify(file, output) {
  const [mime, format] = formatFor(file.originalname, file.mimetype);
  const image = mime.startsWith('image/');
  const limit = (image ? 10 : 50) * MiB;
  if (file.size > limit) throw problem('FILE_TOO_LARGE', 413);
  if (file.size < 1) throw problem('INVALID_FILE_TYPE');
  if (!image) {
    if (!await videoMatches(file.path, format)) throw problem('INVALID_FILE_TYPE');
  } else {
    try {
      const input = sharp(file.path, { animated: true, failOn: 'warning', limitInputPixels: MAX_PIXELS });
      const meta = await input.metadata();
      if (meta.format !== format || !meta.width || !meta.height ||
          meta.width * meta.height > MAX_PIXELS || meta.pages > 240) throw problem('INVALID_FILE_TYPE');
      if (output) {
        if (!meta.pages || meta.pages === 1) input.rotate();
        // A stream cap also covers small compressed inputs that expand on re-encoding.
        const { pipeline } = require('node:stream/promises');
        const { createWriteStream } = require('node:fs');
        let size = 0;
        await pipeline(input.toFormat(format), async function* (chunks) {
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > limit) throw problem('FILE_TOO_LARGE', 413);
            yield chunk;
          }
        }, createWriteStream(output, { flags: 'wx', mode: 0o600 }));
        file.size = size;
        await fs.unlink(file.path);
        file.path = output;
      }
    } catch (error) {
      if (error.status || ['EACCES', 'ENOSPC', 'EROFS'].includes(error.code)) throw error;
      throw problem('INVALID_FILE_TYPE');
    }
  }
  return { type: image ? 'image' : 'video', mime, ext: format === 'jpeg' ? 'jpg' : format };
}

async function freeSpace(dir, reserve) {
  const stats = await fs.statfs(dir);
  if (stats.bavail * stats.bsize < reserve + Math.max(1024 * MiB, stats.blocks * stats.bsize * 0.05)) {
    console.error('SOCIAL_STORAGE_LOW: upload refused at disk reserve');
    throw problem('STORAGE_LOW', 507);
  }
}
const errors = {
  LIMIT_FILE_SIZE: [413, 'FILE_TOO_LARGE', '文件过大，请选择较小的图片或视频。'],
  LIMIT_UNEXPECTED_FILE: [400, 'TOO_MANY_FILES', '附件数量过多或上传字段不正确。'],
  INVALID_FILE_TYPE: [400, 'INVALID_FILE_TYPE', '文件格式、扩展名或内容不匹配。'],
  STORAGE_LOW: [507, 'STORAGE_LOW', '存储空间不足，暂时无法接收附件。'],
};
errors.FILE_TOO_LARGE = errors.LIMIT_FILE_SIZE;
errors.LIMIT_FILE_COUNT = errors.LIMIT_UNEXPECTED_FILE;

function createSocialUpload({ uploadsDir, maxFileSize = 50 * MiB }) {
  const storage = multer.diskStorage({
    destination(req, file, done) {
      // Lazy allocation: text-only posts do not access the upload volume.
      req.stageReady ||= (async () => {
        await fs.mkdir(uploadsDir, { recursive: true });
        await freeSpace(uploadsDir, MAX_BODY + 10 * MiB);
        return fs.mkdtemp(path.join(uploadsDir, '.incoming-'));
      })();
      req.stageReady.then(dir => done(null, dir), done);
    },
    filename(req, file, done) { done(null, randomUUID()); },
  });
  const receive = multer({
    storage, limits: { fileSize: Math.min(maxFileSize, 50 * MiB), files: 5, fields: 12,
      fieldSize: 16 * 1024, fieldNameSize: 64, parts: 18, headerPairs: 32 },
    fileFilter(req, file, done) {
      try { formatFor(file.originalname, file.mimetype); } catch (error) { return done(error); }
      done(null, true);
    },
  }).array('media', 5);
  return (req, res, next) => {
    if (Number(req.headers['content-length']) > MAX_BODY) {
      return res.status(413).json({ code: 'FILE_TOO_LARGE', error: '本次上传过大。' });
    }
    let cleaning;
    const cleanup = () => {
      if (!req.stageReady) return Promise.resolve();
      return cleaning ||= req.stageReady.then(dir => fs.rm(dir, { recursive: true, force: true }), () => {})
        .catch(() => console.error('SOCIAL_STAGE_CLEANUP_FAILED'));
    };
    req.discardStage = cleanup;
    res.once?.('finish', cleanup);
    res.once?.('close', cleanup);
    req.once('aborted', cleanup);
    let bytes = 0;
    const count = chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY) req.destroy(problem('FILE_TOO_LARGE', 413));
    };
    // Install after multer attaches its parser, without starting an unconsumed stream.
    receive(req, res, async error => {
      req.off('data', count);
      try {
        if (error) throw error;
        for (const file of req.files || []) {
          const normalized = path.join(file.destination, randomUUID());
          const { type, ext, mime } = await verify(file, normalized);
          file.filename = type + '-' + randomUUID() + '.' + ext;
          file.mimetype = mime;
        }
        if (req.aborted || res.destroyed) return await cleanup();
        return next();
      } catch (err) {
        await cleanup();
        if (res.headersSent || res.destroyed) return;
        const [status, code, message] = errors[err.code] || (err instanceof multer.MulterError || /boundary|unexpected end/i.test(err.message)
          ? [400, 'INVALID_MULTIPART', '上传内容不完整或字段过多。']
          : [500, 'UPLOAD_STORAGE_UNAVAILABLE', '图片上传服务暂不可用，请联系管理员检查上传目录权限。']);
        if (status >= 500) console.error('SOCIAL_UPLOAD_FAILED', code);
        return res.status(status).json({ code, error: message });
      }
    });
    if (/^multipart\/form-data/i.test(req.headers['content-type'] || '')) req.on('data', count);
  };
}
module.exports = { createSocialUpload, verify, freeSpace, MiB };
