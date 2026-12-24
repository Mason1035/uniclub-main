const ScfStorageAdapter = require('./ScfStorageAdapter');
const { safeMediaKey, fail, MAX_IMAGE_BYTES } = require('../../utils/activityMediaPolicy');

class ActivityMediaStorage extends ScfStorageAdapter {
  constructor(env = process.env, dependencies = {}) {
    super(env, dependencies);
    this.directoryPrefix = 'activity/';
    this.business = 'activity';
  }
  describe() {
    return { provider: 'scf', configured: super.describe().configured && this.serviceSecret.length >= 32, requiresSecuredScf: true };
  }
  params(key) {
    if (!safeMediaKey(key)) fail(400, '活动图片路径无效。', 'INVALID_MEDIA_KEY');
    return { Bucket: this.config.bucket, Region: this.config.region, Key: key };
  }
  cloudParams(extra = {}) { return { bucket: this.config.bucket, region: this.config.region, prefix: 'activity/', business: 'activity', ...extra }; }
  async authorizeImage(key, mimeType, uploadId, fileSize) {
    this.params(key);
    if (!Number.isSafeInteger(fileSize) || fileSize < 12 || fileSize > MAX_IMAGE_BYTES) fail(400, '图片上传大小无效。', 'INVALID_IMAGE_SIZE');
    const headers = { 'Content-Type': mimeType, 'x-cos-acl': 'private', 'x-cos-forbid-overwrite': 'true', 'x-cos-meta-classhub-upload': uploadId };
    // XHR sends the known Blob length itself; Content-Length is a forbidden
    // browser-set header, so sign it without asking client code to set it.
    const data = await this.call('getObjectUrl', { ...this.params(key), Method: 'PUT', Sign: true, Expires: 300, Headers: { ...headers, 'Content-Length': String(fileSize) } });
    return { url: this.validateUrl(data.Url, key), method: 'PUT', headers, expiresAt: new Date(Date.now() + 300000) };
  }
  async downloadUrl(key) {
    this.params(key);
    const data = await this.request(`${this.functionUrl}/download`, this.cloudParams({ key }));
    if (data.secured !== true || data.business !== 'activity') fail(503, '云函数尚未支持受保护的活动图片读取。', 'ACTIVITY_SCF_UPGRADE_REQUIRED');
    return this.validateUrl(data.url, key);
  }
  async putThumbnail(key, bytes, uploadId) {
    this.params(key);
    try {
      const existing = await this.headObject(key);
      if (existing.fileSize !== bytes.length || existing.mimeType.split(';')[0] !== 'image/webp' || existing.uploadId !== uploadId) fail(409, '缩略图与上传会话不一致。', 'OBJECT_MISMATCH');
      return;
    } catch (error) { if (error.code !== 'OBJECT_MISSING') throw error; }
    try {
      const signed = await this.authorizeImage(key, 'image/webp', uploadId, bytes.length);
      await this.http.put(signed.url, bytes, { headers: signed.headers, timeout: 60000,
        maxRedirects: 0, maxBodyLength: MAX_IMAGE_BYTES });
    } catch (error) {
      // Concurrent idempotent completion may have written the same thumbnail.
      const existing = await this.headObject(key);
      if (existing.fileSize !== bytes.length || existing.uploadId !== uploadId || existing.mimeType.split(';')[0] !== 'image/webp') throw error;
    }
  }
}
module.exports = ActivityMediaStorage;
