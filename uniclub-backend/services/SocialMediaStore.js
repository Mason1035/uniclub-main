const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const SocialPost = require('../models/SocialPost');
const { mediaName, safeName } = require('../utils/socialAccess');
const { verify, freeSpace, MiB } = require('../middleware/socialUpload');

const uploadsDir = process.env.NODE_ENV === 'test' && process.env.TEST_SOCIAL_DIR ||
  path.join(__dirname, '../public/uploads/social');
const limits = Object.freeze({ member: 500 * MiB, global: 4096 * MiB, files: 12000, memberFiles: 500 });
const failure = (status, message) => Object.assign(new Error(message), { status });
const busy = () => failure(429, '附件处理繁忙，请稍后重试。');
const leases = () => mongoose.connection.collection('social_media_leases');

// Single-document compare-and-set works even on standalone MongoDB. The
// collection has only fixed slot keys, a commit lock and one key per uploader.
async function acquire(key, ms) {
  const owner = randomUUID();
  const until = new Date(Date.now() + ms);
  try {
    await leases().updateOne({ _id: key, until: { $lte: new Date() } },
      { $set: { owner, until } }, { upsert: true });
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
  return {
    check() { if (Date.now() >= until.getTime() - 5000) throw busy(); },
    release: () => leases().deleteOne({ _id: key, owner }).catch(() => console.error('SOCIAL_LEASE_RELEASE_FAILED')),
  };
}

async function uploadSlot(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  const owned = [];
  let timer;
  const release = () => {
    clearTimeout(timer);
    for (const slot of owned.splice(0)) void slot.release();
  };
  try {
    const member = await acquire('account:' + req.user.userId, 360000);
    if (!member) throw busy();
    owned.push(member);
    for (let i = 0; i < 3; i++) {
      const global = await acquire('incoming:' + i, 360000);
      if (global) {
        owned.push(global);
        if (req.aborted || res.destroyed) return release();
        timer = setTimeout(() => req.destroy(), 300000);
        timer.unref();
        res.once('close', release);
        res.once('finish', release);
        return next();
      }
    }
    throw busy();
  } catch (error) {
    release();
    if (error.status === 429) return res.status(429).json({ error: error.message });
    return res.status(503).json({ error: '无法核实上传限额。' });
  }
}

function filenames(post) {
  if (!post) return [];
  return [...(post.media || []), { url: post.imageUrl }].map(mediaName).filter(Boolean);
}
async function inventory() {
  const sizes = new Map();
  const stages = [];
  let bytes = 0;
  const dir = await fs.opendir(uploadsDir);
  for await (const entry of dir) {
    const file = path.join(uploadsDir, entry.name);
    if (entry.isDirectory() && /^\.incoming-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      stages.push(file);
    } else if (entry.isFile()) {
      const stat = await fs.lstat(file);
      sizes.set(entry.name, stat.size);
      bytes += stat.size;
    }
  }
  return { sizes, bytes, stages };
}

async function quota(user, added, removed, caps) {
  const { sizes, bytes } = await inventory();
  const held = new Set();
  const rows = SocialPost.find({ author: user, status: { $ne: 'deleted' } })
    .select('media.filename media.url imageUrl').lean().cursor();
  for await (const row of rows) for (const name of filenames(row)) held.add(name);
  // Replaced files still count towards the global high-water mark until
  // unlink succeeds. Credit the owner's old attachment only on replacement.
  for (const name of removed) held.delete(name);
  let userBytes = 0;
  for (const name of held) userBytes += sizes.get(name) || 0;
  const incoming = added.reduce((n, file) => n + file.size, 0);
  if (userBytes + incoming > caps.member || held.size + added.length > caps.memberFiles) {
    throw failure(413, '个人动态附件已达到存储上限，请先移除不再使用的附件。');
  }
  if (bytes + incoming > caps.global || sizes.size + added.length > caps.files) {
    console.error('SOCIAL_STORAGE_LIMIT');
    throw failure(507, '班级动态附件存储已满，请联系管理员。');
  }
  await freeSpace(uploadsDir, 0);
}

async function unreferenced(names) {
  const pending = new Set(names.filter(safeName));
  if (!pending.size) return pending;
  const rows = SocialPost.find({ status: { $ne: 'deleted' } }).select('media.filename media.url imageUrl').lean().cursor();
  for await (const row of rows) {
    for (const name of filenames(row)) pending.delete(name);
    if (!pending.size) break;
  }
  return pending;
}
async function reclaim(names) {
  for (const name of await unreferenced(names)) {
    await fs.rm(path.join(uploadsDir, name), { force: true });
  }
}

// The lock covers both the on-disk budget and the database update. A file is
// never readable until a visible post references it. Never unlink on an
// ambiguous database outcome without confirming the file is unreferenced.
async function publish(req, removed, save, caps = limits) {
  const files = req.files || [];
  if (!files.length && !removed.length) return save();
  const lock = await acquire('commit', 120000);
  if (!lock) throw busy();
  const moved = [];
  try {
    if (files.length) await quota(req.user.userId, files, removed, caps);
    for (const file of files) {
      lock.check();
      if (!safeName(file.filename) || req.aborted || req.res?.destroyed) throw busy();
      // mkdtemp and final objects share a volume. link() never overwrites.
      await fs.link(file.path, path.join(uploadsDir, file.filename));
      moved.push(file.filename);
    }
    lock.check();
    const post = await save();
    if (!post) throw failure(409, '动态已变更，请刷新后重试。');
    if (removed.length) await reclaim(removed).catch(() => console.error('SOCIAL_RECLAIM_DEFERRED'));
    return post;
  } catch (error) {
    await reclaim(moved).catch(() => console.error('SOCIAL_ROLLBACK_DEFERRED'));
    throw error;
  } finally {
    await lock.release();
    await req.discardStage?.();
  }
}

async function reconcile() {
  const lock = await acquire('commit', 120000);
  if (!lock) return;
  try {
    const { sizes, stages, bytes } = await inventory();
    const cutoff = Date.now() - 3600000;
    for (const stage of stages) {
      if ((await fs.lstat(stage)).mtimeMs < cutoff) await fs.rm(stage, { recursive: true, force: true });
    }
    // Never auto-delete unknown historical files. Only this writer's UUIDs
    // are candidates after a grace period and a fresh reference check.
    const candidates = [];
    for (const name of sizes.keys()) {
      if (safeName(name) && /^(?:image|video)-[0-9a-f-]{36}\./.test(name) &&
          (await fs.lstat(path.join(uploadsDir, name))).mtimeMs < cutoff) candidates.push(name);
    }
    lock.check();
    await reclaim(candidates);
    if (bytes > limits.global * 0.85 || sizes.size > limits.files * 0.85) {
      console.warn('SOCIAL_STORAGE_HIGH', { bytes, files: sizes.size });
    }
    await freeSpace(uploadsDir, 0);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally { await lock.release(); }
}

async function serve(req, res) {
  const name = req.params.filename;
  if (!safeName(name) || !filenames(req.post).includes(name)) return res.sendStatus(404);
  try {
    const file = path.join(uploadsDir, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return res.sendStatus(404);
    const { mime, type } = await verify({ originalname: name, size: stat.size, path: file });
    if (!name.startsWith(type + '-')) return res.sendStatus(404);
    res.set({
      'Content-Type': mime, 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store', 'Content-Disposition': 'attachment; filename="' + name + '"',
    });
    return res.sendFile(file, { cacheControl: false, lastModified: false, etag: false }, error => {
      if (error && !res.headersSent && !res.destroyed) res.sendStatus(error.status === 416 ? 416 : 404);
    });
  } catch { return res.sendStatus(404); }
}

module.exports = { uploadsDir, uploadSlot, filenames, publish, reconcile, serve, failure };
