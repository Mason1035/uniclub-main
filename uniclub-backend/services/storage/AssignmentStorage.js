const { createReadStream } = require('node:fs');
const CosStorageAdapter = require('./CosStorageAdapter');
const { assertId, fail } = require('../../utils/quantificationPolicy');

function assignmentPrefix(id) {
  assertId(id);
  return `classhub-assignments/${id.toLowerCase()}/`;
}

class AssignmentStorage extends CosStorageAdapter {
  constructor(env = process.env, target) {
    super({
      COS_BUCKET: target?.bucket || env.ASSIGNMENT_COS_BUCKET || env.COS_BUCKET,
      COS_REGION: target?.region || env.ASSIGNMENT_COS_REGION || env.COS_REGION,
      COS_SECRET_ID: env.ASSIGNMENT_COS_SECRET_ID || env.COS_SECRET_ID,
      COS_SECRET_KEY: env.ASSIGNMENT_COS_SECRET_KEY || env.COS_SECRET_KEY,
    });
  }

  target() {
    this.getClient();
    return { bucket: this.config.bucket, region: this.config.region };
  }

  bucketParams() {
    return { Bucket: this.config.bucket, Region: this.config.region };
  }

  createDirectory(id) {
    return this.call('putObject', {
      ...this.bucketParams(), Key: assignmentPrefix(id), Body: Buffer.alloc(0), ContentLength: 0, ACL: 'private',
    });
  }

  async putFile(id, key, path, size) {
    if (!key.startsWith(assignmentPrefix(id))) fail(500, '作业文件路径无效。');
    const body = createReadStream(path);
    try {
      await this.call('putObject', {
        ...this.bucketParams(), Key: key, Body: body, ContentLength: size, ACL: 'private',
        ContentType: 'application/octet-stream', ContentDisposition: 'attachment',
      });
    } finally {
      body.destroy();
    }
  }

  async download(id, key, filename) {
    if (!key.startsWith(assignmentPrefix(id))) fail(500, '作业文件路径无效。');
    const disposition = `attachment; filename="assignment"; filename*=UTF-8''${encodeURIComponent(filename).replace(/'/g, '%27')}`;
    const data = await this.call('getObjectUrl', {
      ...this.bucketParams(), Key: key, Sign: true, Expires: 120, Protocol: 'https:',
      Query: { 'response-content-disposition': disposition },
    });
    return data.Url;
  }

  deleteAssignment(id) {
    return this.deleteStoredObjects(assignmentPrefix(id));
  }

  deleteSubmission(id, key) {
    const prefix = assignmentPrefix(id);
    if (typeof key !== 'string' || !key.startsWith(prefix) || !/^[a-z\d-]+\.[a-z\d]{1,10}$/i.test(key.slice(prefix.length))) {
      fail(500, '作业文件路径无效。');
    }
    return this.deleteStoredObjects(key, true);
  }

  async deleteStoredObjects(prefix, exact = false) {
    const bucket = this.bucketParams();
    const versioning = await this.call('getBucketVersioning', bucket);
    const versioned = ['Enabled', 'Suspended'].includes(versioning.VersioningConfiguration?.Status);
    if (exact && !versioned) {
      await this.call('deleteObject', { ...bucket, Key: prefix });
      return;
    }
    // Each successful batch empties the current first page. Re-list from the
    // start so interrupted deletions can resume without a stored cursor.
    for (let attempt = 0; attempt < 20; attempt++) {
      const list = await this.call(versioned ? 'listObjectVersions' : 'getBucket', { ...bucket, Prefix: prefix, MaxKeys: 1000 });
      const listed = versioned
        ? [...(list.Versions || []), ...(list.DeleteMarkers || [])].map(({ Key, VersionId }) => ({ Key, VersionId }))
        : (list.Contents || []).map(({ Key }) => ({ Key }));
      if ((!listed.length && [true, 'true'].includes(list.IsTruncated)) || listed.some(object => !object.Key?.startsWith(prefix))) {
        fail(502, '云端返回的作业目录不完整，作业已保留，可重新尝试清理。');
      }
      const objects = exact ? listed.filter(object => object.Key === prefix) : listed;
      if (!objects.length) return;
      if (versioned && objects.some(object => !object.VersionId)) {
        fail(502, '云端返回的作业目录不完整，作业已保留，可重新尝试清理。');
      }
      const result = await this.call('deleteMultipleObject', { ...bucket, Objects: objects, Quiet: true });
      if (result.Error?.length) fail(502, '部分云端文件删除失败，作业已保留，可重新尝试清理。');
    }
    fail(502, '云端清理尚未完成，请重新尝试。');
  }
}

module.exports = { AssignmentStorage, assignmentPrefix };
