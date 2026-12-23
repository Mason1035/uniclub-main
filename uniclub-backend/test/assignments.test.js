const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { validateAssignment, validateSubmission } = require('../utils/assignmentPolicy');
const { AssignmentStorage, assignmentPrefix } = require('../services/storage/AssignmentStorage');

const id = '123456789012345678901234';
const validInput = {
  title: '实验一',
  description: '提交报告和代码。',
  dueAt: '2030-01-01T12:00:00.000Z',
  allowedExtensions: ['.ZIP', 'pdf', 'zip'],
  maxSizeMb: 20,
};

test('creation validates deadline and size and normalizes allowed extensions', () => {
  assert.deepEqual(validateAssignment(validInput).allowedExtensions, ['zip', 'pdf']);
  for (const bad of [
    { dueAt: '2000-01-01T12:00:00.000Z' }, { dueAt: '2030-01-01' },
    { maxSizeMb: 51 }, { maxSizeMb: '20' }, { allowedExtensions: ['../zip'] },
    { state: 'published' },
  ]) {
    assert.throws(() => validateAssignment({ ...validInput, ...bad }), error => error.status === 400);
  }
});

test('submission rejects disallowed types, excessive files, and fake ZIP signatures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'classhub-assignment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'upload');
  const assignment = validateAssignment(validInput);
  const name = Buffer.from('实验.zip').toString('latin1');
  await writeFile(path, Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]));
  assert.equal((await validateSubmission({ path, originalname: name, size: 22 }, assignment)).originalFilename, '实验.zip');
  await assert.rejects(validateSubmission({ path, originalname: 'test.exe', size: 22 }, assignment), { status: 400 });
  await assert.rejects(validateSubmission({ path, originalname: 'test.zip', size: 21 * 1024 * 1024 }, assignment), { status: 413 });
  await writeFile(path, 'not a zip');
  await assert.rejects(validateSubmission({ path, originalname: 'test.zip', size: 9 }, assignment), { status: 400 });
});

test('cloud cleanup removes stored versions and delete markers under exactly one assignment prefix', async () => {
  const prefix = assignmentPrefix(id);
  const storage = new AssignmentStorage();
  storage.config = { bucket: 'classhub-123456', region: 'ap-chengdu' };
  let deleted = false;
  storage.call = async (method, params) => {
    assert.equal(params.Bucket, 'classhub-123456');
    if (method === 'getBucketVersioning') return { VersioningConfiguration: { Status: 'Suspended' } };
    if (method === 'listObjectVersions') {
      assert.equal(params.Prefix, prefix);
      return deleted ? { Versions: [], DeleteMarkers: [] } : {
        Versions: [{ Key: `${prefix}file.zip`, VersionId: 'v1' }],
        DeleteMarkers: [{ Key: `${prefix}file.zip`, VersionId: 'v2' }],
      };
    }
    assert.equal(method, 'deleteMultipleObject');
    assert.deepEqual(params.Objects, [
      { Key: `${prefix}file.zip`, VersionId: 'v1' },
      { Key: `${prefix}file.zip`, VersionId: 'v2' },
    ]);
    deleted = true;
    return { Error: [] };
  };
  await storage.deleteAssignment(id);
  assert.equal(deleted, true);
});

test('cloud cleanup fails on partial or out-of-prefix deletion', async () => {
  const storage = new AssignmentStorage();
  const prefix = assignmentPrefix(id);
  for (const key of [prefix, 'other/file.zip']) {
    storage.call = async method => {
      if (method === 'getBucketVersioning') return { VersioningConfiguration: {} };
      if (method === 'getBucket') return { Contents: [{ Key: key }] };
      assert.equal(key, prefix, 'An unrelated key must not be sent to COS deletion');
      return { Error: [{ Code: 'AccessDenied' }] };
    };
    await assert.rejects(storage.deleteAssignment(id), { status: 502 });
  }
});

test('a submission can be removed without touching its directory marker or a classmate’s file', async () => {
  const prefix = assignmentPrefix(id);
  const key = `${prefix}first.zip`;
  const other = `${prefix}second.zip`;
  const storage = new AssignmentStorage();
  const objects = new Set([prefix, key, other]);
  storage.call = async (method, params) => {
    if (method === 'getBucketVersioning') return { VersioningConfiguration: {} };
    assert.equal(method, 'deleteObject');
    assert.equal(params.Key, key);
    objects.delete(params.Key);
  };
  assert.throws(() => storage.deleteSubmission(id, prefix), { status: 500 });
  assert.throws(() => storage.deleteSubmission(id, 'different-assignment/first.zip'), { status: 500 });
  await storage.deleteSubmission(id, key);
  await storage.deleteSubmission(id, key);
  assert.deepEqual([...objects], [prefix, other]);
});

test('versioned withdrawal removes only exact-key versions and delete markers', async () => {
  const key = `${assignmentPrefix(id)}first.zip`;
  const related = { Key: `${key}.backup`, VersionId: 'v3' };
  const version = { Key: key, VersionId: 'v1' };
  const marker = { Key: key, VersionId: 'v2' };
  const storage = new AssignmentStorage();
  let deleted = false;
  storage.call = async (method, params) => {
    if (method === 'getBucketVersioning') return { VersioningConfiguration: { Status: 'Enabled' } };
    if (method === 'listObjectVersions') {
      assert.equal(params.Prefix, key);
      return deleted ? { Versions: [related] } : { Versions: [version, related], DeleteMarkers: [marker] };
    }
    assert.equal(method, 'deleteMultipleObject');
    assert.deepEqual(params.Objects, [version, marker]);
    deleted = true;
    return {};
  };
  await storage.deleteSubmission(id, key);
  assert.equal(deleted, true);
});
