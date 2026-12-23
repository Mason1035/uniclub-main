const { extname } = require('node:path');
const { open } = require('node:fs/promises');
const { assertFields, fail } = require('./quantificationPolicy');

const MIB = 1024 * 1024;
const MAX_SIZE_MB = 50;
const SIGNATURES = {
  zip: ['504b0304', '504b0506', '504b0708'],
  rar: ['526172211a0700', '526172211a070100'],
  '7z': ['377abcaf271c'],
  gz: ['1f8b'],
  pdf: ['255044462d'],
};

function validateAssignment(body, now = new Date()) {
  assertFields(body, ['title', 'description', 'dueAt', 'allowedExtensions', 'maxSizeMb']);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!title || title.length > 120 || description.length > 4000) {
    fail(400, '请填写作业标题（最多 120 字），说明最多 4000 字。');
  }
  const dueAt = new Date(body.dueAt);
  if (typeof body.dueAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(body.dueAt)
    || !Number.isFinite(dueAt.getTime()) || dueAt <= now) {
    fail(400, '请选择晚于当前时间的截止时间。');
  }
  if (!Array.isArray(body.allowedExtensions) || !body.allowedExtensions.length || body.allowedExtensions.length > 12) {
    fail(400, '请设置 1 至 12 种文件扩展名。');
  }
  const extensions = body.allowedExtensions.map(value => typeof value === 'string' ? value.trim().toLowerCase().replace(/^\./, '') : '');
  if (extensions.some(extension => !/^[a-z0-9]{1,10}$/.test(extension))) fail(400, '扩展名只能包含 1 至 10 位字母或数字。');
  if (!Number.isInteger(body.maxSizeMb) || body.maxSizeMb < 1 || body.maxSizeMb > MAX_SIZE_MB) {
    fail(400, `文件大小上限须为 1 至 ${MAX_SIZE_MB} MiB 的整数。`);
  }
  return { title, description, dueAt, allowedExtensions: [...new Set(extensions)], maxSizeMb: body.maxSizeMb };
}

async function validateSubmission(file, assignment) {
  if (!file || !Number.isSafeInteger(file.size) || file.size < 1) fail(400, '请选择非空作业文件。');
  if (file.size > assignment.maxSizeMb * MIB) fail(413, `文件大小不能超过 ${assignment.maxSizeMb} MiB。`);
  // Multipart clients usually send UTF-8 filenames. Preserve legacy Latin-1
  // filenames when the raw bytes are not valid UTF-8.
  const bytes = Buffer.from(file.originalname, 'latin1');
  const decoded = bytes.toString('utf8');
  const originalFilename = (Buffer.from(decoded).equals(bytes) ? decoded : file.originalname).trim();
  const extension = extname(originalFilename).slice(1).toLowerCase();
  if (!originalFilename || originalFilename.length > 180 || /[\u0000-\u001f\u007f/\\]/.test(originalFilename)
    || !assignment.allowedExtensions.includes(extension)) fail(400, '文件名或扩展名不符合本次作业要求。');
  const signatures = Object.hasOwn(SIGNATURES, extension) ? SIGNATURES[extension] : null;
  if (signatures) {
    const handle = await open(file.path, 'r');
    try {
      const buffer = Buffer.alloc(8);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const header = buffer.subarray(0, bytesRead).toString('hex');
      if (!signatures.some(signature => header.startsWith(signature))) fail(400, '文件内容与扩展名不符。');
    } finally {
      await handle.close();
    }
  }
  return { originalFilename, fileSize: file.size, extension };
}

module.exports = { MIB, MAX_SIZE_MB, validateAssignment, validateSubmission };
