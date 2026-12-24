// Opt in with CLASSHUB_TEST_MONGO=mongodb://127.0.0.1:<port> node --test test/securityBoundaries.integration.js
// No settings from the app, live records, network providers or shared uploads.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const express = require('express');
const bcrypt = require('bcryptjs');
const sharp = require('sharp');
const uri = process.env.CLASSHUB_TEST_MONGO;
if (!/^mongodb:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(uri || '')) {
  throw new Error('Set CLASSHUB_TEST_MONGO to a disposable local MongoDB host and port, without database or credentials');
}
const database = 'classhub_test_' + crypto.randomBytes(12).toString('hex');
const key = () => crypto.randomBytes(32).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: key(), LLM_GATEWAY_SECRET: key() });
const User = require('../models/User');
const Roster = require('../models/EnrolledUser');
const Post = require('../models/SocialPost');
const Follow = require('../models/Follow');
const Comment = require('../models/Comment');
const Resource = require('../models/Resource');
const Engagement = require('../models/UserEngagement');
const News = require('../models/News');
const Event = require('../models/Event');
const { WorkspaceQuota } = require('../services/WorkspaceQuota');
const { AssistantQuotaService } = require('../services/AssistantQuotaService');
const password = key();
const id = () => new mongoose.Types.ObjectId();
let directory, server, url, alice, bob, photo;

async function call(route, user, method = 'GET', data) {
  const form = data instanceof FormData;
  const headers = { ...(user?.token ? { authorization: 'Bearer ' + user.token } : {}),
    ...(user?.cookie ? { cookie: user.cookie } : {}),
    ...(data && !form ? { 'content-type': 'application/json' } : {}) };
  const response = await fetch(url + route, { method, headers,
    body: form ? data : JSON.stringify(data), redirect: 'manual' });
  const body = response.headers.get('content-type')?.includes('application/json')
    ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}
async function login(account, browserSession = true) {
  const response = await call('/api/auth/login', null, 'POST', { uniqueId: account.uniqueId, password, browserSession });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  if (browserSession) {
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    assert.match(response.body.token, /^web:/);
  }
  return { id: String(account._id), uniqueId: account.uniqueId, token: response.body.token, cookie: cookie?.split(';')[0] };
}
async function account(name) {
  const uniqueId = 'local_' + name;
  await Roster.create({ name, uniqueId });
  const row = await User.create({ name, uniqueId, passwordHash: bcrypt.hashSync(password, 4),
    role: 'student', isEnrolled: true, settings: { profileVisibility: 'club-members' },
    profile: { avatar: { contentType: 'image/png', data: 'data:image/png;base64,' + photo.toString('base64') } } });
  return login(row);
}
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'social-private-'));
  process.env.TEST_SOCIAL_DIR = directory;
  await mongoose.connect(uri + '/' + database, { serverSelectionTimeoutMS: 3000 });
  assert.equal(mongoose.connection.name, database);
  const app = express();
  app.use(require('../routes/llmGateway').createLlmGateway());
  app.use(express.json());
  for (const [prefix, name] of Object.entries({ auth: 'auth', users: 'user', social: 'social',
    comments: 'comment', engagement: 'engagement', resources: 'resource' })) {
    app.use('/api/' + prefix, require('../routes/' + name + 'Router'));
  }
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  url = 'http://127.0.0.1:' + server.address().port;
  photo = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'green' } }).png().toBuffer();
  alice = await account('alice');
  bob = await account('bob');
});
after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
});
test('logout revokes browser, API and workspace sessions without locking out a fresh login', async () => {
  const web = await account('logout');
  const cli = await login({ uniqueId: web.uniqueId, _id: web.id }, false);
  const me = '/api/auth/me';
  assert.equal((await call(me, web)).status, 200);
  assert.equal((await call(me, cli)).status, 200);
  assert.equal((await call(me, { token: web.token })).status, 401);
  assert.equal((await call(me, { ...web, cookie: bob.cookie })).status, 401);
  const gateway = await call('/api/llm/session', web, 'POST');
  assert.equal(gateway.status, 200);
  const llm = { cookie: gateway.headers.get('set-cookie').split(';')[0] };
  const logout = await call('/api/auth/logout', web, 'POST');
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /classhub_llm=/);
  assert.equal((await call(me, web)).status, 401);
  assert.equal((await call(me, cli)).status, 401);
  assert.equal((await call('/LLM/api/models', llm)).status, 401);
  const fresh = await login({ uniqueId: web.uniqueId, _id: web.id });
  assert.equal((await call('/api/auth/logout', web, 'POST')).status, 401);
  assert.equal((await call(me, fresh)).status, 200);
});
test('avatars track current profile visibility and current roster membership', async () => {
  const member = await account('roster');
  const route = '/api/users/avatar/' + member.id;
  const own = { cookie: member.cookie }, other = { cookie: bob.cookie };
  assert.equal((await call(route)).status, 404);
  assert.equal((await call(route, other)).status, 200);
  await User.updateOne({ _id: member.id }, { $set: { 'settings.profileVisibility': 'private' } });
  assert.equal((await call(route, other)).status, 404);
  const ownPhoto = await call(route, own);
  assert.equal(ownPhoto.status, 200);
  assert.match(ownPhoto.headers.get('cache-control'), /no-store/);
  await User.updateOne({ _id: member.id }, { $set: { 'settings.profileVisibility': 'public' } });
  assert.equal((await call(route)).status, 200);
  await Roster.deleteOne({ uniqueId: member.uniqueId });
  assert.equal((await call('/api/users/avatar/' + alice.id, own)).status, 404);
  assert.equal((await call('/api/social/posts', member)).status, 403);
});
test('feeds, counts, follow state and discussions must agree when visibility changes', async () => {
  const posts = await Post.create(['private', 'public', 'club-members', 'friends'].map(visibility =>
    ({ author: alice.id, visibility, content: 'fixture ' + visibility })));
  const feed = '/api/social/posts?userId=' + alice.id;
  assert.equal((await call(feed)).status, 401);
  assert.equal((await call(feed, alice)).body.pagination.total, 4);
  const initial = await call(feed, bob);
  assert.equal(initial.body.pagination.total, 2);
  assert.equal(initial.body.posts.some(post => post.author.uniqueId || post.author.profile), false);
  const follow = await Follow.create({ followerId: bob.id, followingId: alice.id, status: 'pending' });
  assert.equal((await call(feed, bob)).body.pagination.total, 2);
  await Follow.updateOne({ _id: follow._id }, { $set: { status: 'accepted' } });
  assert.equal((await call(feed, bob)).body.pagination.total, 3);
  const route = '/api/comments/social/' + posts[3].id;
  const created = await call(route, bob, 'POST', { content: 'one reply' });
  assert.equal(created.status, 201);
  assert.equal((await call(route + '/count', bob)).body.count, 1);
  const ref = created.body._id;
  assert.equal((await call('/api/comments/social/' + posts[2].id, bob, 'POST',
    { content: 'wrong thread', parentCommentId: ref })).status, 404);
  await Follow.deleteOne({ _id: follow._id });
  for (const [endpoint, method] of [[route], [route + '/count'], [route, 'POST'],
    ['/api/comments/' + ref + '/replies'], ['/api/comments/' + ref, 'PUT'],
    ['/api/comments/' + ref + '/view', 'PUT'], ['/api/comments/' + ref, 'DELETE'],
    ['/api/engagement/like/Comment/' + ref, 'POST'], ['/api/social/posts/' + posts[3].id + '/comments']]) {
    const result = await call(endpoint, bob, method, method ? { content: 'denied' } : undefined);
    assert.equal(result.status, 404, endpoint);
  }
  assert.equal((await Comment.findById(ref)).text, 'one reply');
  assert.equal((await call(route, alice)).body.comments.length, 1);
});

test('new and legacy discussions respect news, resource and event publication state', async () => {
  const newsId = id(), eventId = id(), resourceId = id(), ref = id();
  await News.collection.insertOne({ _id: newsId, author: id(), status: 'approved', publishedAt: new Date() });
  await Comment.collection.insertOne({ _id: ref, articleId: newsId, userId: id(), text: 'legacy', status: 'active' });
  assert.equal((await call('/api/comments/article/' + newsId)).body.comments.length, 1);
  await News.updateOne({ _id: newsId }, { $set: { status: 'pending' } });
  assert.equal((await call('/api/comments/article/' + newsId)).status, 404);
  assert.equal((await call('/api/comments/news/' + newsId + '/count', bob)).status, 404);
  assert.equal((await call('/api/comments/' + ref + '/replies', bob)).status, 404);
  await Event.collection.insertOne({ _id: eventId, status: 'published', registrations: [], registrationSchemaVersion: 1 });
  assert.equal((await call('/api/comments/event/' + eventId)).status, 401);
  assert.equal((await call('/api/comments/event/' + eventId, alice)).status, 200);
  await Event.updateOne({ _id: eventId }, { $set: { deletedAt: new Date() } });
  assert.equal((await call('/api/comments/event/' + eventId, alice)).status, 404);
  await Resource.collection.insertOne({ _id: resourceId, uploadedBy: id(), status: 'pending' });
  assert.equal((await call('/api/comments/resource/' + resourceId, bob, 'POST', { content: 'denied' })).status, 404);
  assert.equal(await Comment.countDocuments({ contentId: resourceId }), 0);
});
test('resource counters reject missing or unavailable parents and count concurrent clicks once', async () => {
  const resourceId = id();
  const route = '/api/resources/' + resourceId;
  for (const endpoint of [route + '/view', route + '/download', '/api/engagement/like/Resource/' + resourceId]) {
    assert.equal((await call(endpoint, bob, 'POST')).status, 404);
  }
  await Resource.collection.insertOne({ _id: resourceId, uploadedBy: id(), status: 'pending', views: 0, downloadCount: 0 });
  assert.equal((await call(route + '/view', bob, 'POST')).status, 404);
  assert.equal(await Engagement.countDocuments({ contentId: resourceId }), 0);
  await Resource.updateOne({ _id: resourceId }, { $set: { status: 'approved' } });
  for (const action of ['view', 'download']) {
    const results = await Promise.all(Array.from({ length: 4 }, () => call(route + '/' + action, bob, 'POST')));
    assert.ok(results.every(r => r.status === 200));
  }
  const row = await Resource.findById(resourceId).lean();
  assert.equal(row.views, 1);
  assert.equal(row.downloadCount, 1);
  assert.equal(await Engagement.countDocuments({ contentId: resourceId }), 1);
});
function withPhoto(data = photo) {
  const form = new FormData();
  form.append('content', '班级动态测试');
  form.append('media', new Blob([data], { type: 'image/png' }), 'photo.png');
  return form;
}
test('private files follow post ACLs, invalid uploads do not persist and removal releases disk space', async () => {
  const root = '/api/social/posts';
  const own = { cookie: alice.cookie };
  const third = { cookie: bob.cookie };
  const files = () => fs.readdir(directory);
  const p = await Post.create({ author: alice.id, content: 'this is private', visibility: 'private' });
  const route = root + '/' + p.id;
  assert.equal((await call(root, null, 'POST', withPhoto())).status, 401);
  assert.equal((await call(route, bob, 'PUT', withPhoto())).status, 404);
  assert.deepEqual(await files(), []);
  assert.ok([400, 415].includes((await call(root, alice, 'POST', withPhoto('not a picture'))).status));
  assert.deepEqual(await files(), []);
  const result = await call(route, alice, 'PUT', withPhoto());
  assert.equal(result.status, 200);
  const link = result.body.post.media[0].url;
  assert.equal((await call(link)).status, 401);
  assert.equal((await call(link, third)).status, 404);
  const media = await call(link, own);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
  assert.match(media.headers.get('content-security-policy'), /sandbox/);
  assert.match(media.headers.get('content-disposition'), /^attachment/);
  assert.match(media.headers.get('cache-control'), /no-store/);
  assert.equal((await sharp(media.body).metadata()).format, 'png');
  assert.equal((await files()).length, 1);
  await Post.updateOne({ _id: p._id }, { $set: { visibility: 'club-members' } });
  assert.equal((await call(link, third)).status, 200);
  assert.equal((await call(route, alice, 'PUT', { content: 'removed', imagesToDelete: [link] })).status, 200);
  assert.equal((await call(link, own)).status, 404);
  assert.deepEqual(await files(), []);
  const created = await call(root, alice, 'POST', withPhoto());
  assert.equal(created.status, 201);
  assert.equal((await call(root + '/' + created.body.post._id, alice, 'DELETE')).status, 200);
  assert.deepEqual(await files(), []);
});
test('failed publication and account storage limits leave no permanent files', async () => {
  const store = require('../services/SocialMediaStore');
  const filename = 'image-' + crypto.randomUUID() + '.png';
  const staging = await fs.mkdtemp(path.join(directory, '.incoming-'));
  const file = { size: photo.length, filename, path: path.join(staging, 'test.png') };
  await fs.writeFile(file.path, photo);
  const req = { user: { userId: alice.id }, files: [file] };
  const save = async () => { throw new Error('DB unavailable'); };
  await assert.rejects(store.publish(req, [], save, {
    member: photo.length - 1, memberFiles: 20, files: 30, global: 3000,
  }), { status: 413 });
  await assert.rejects(store.publish(req, [], save), /DB unavailable/);
  assert.deepEqual(await fs.readdir(directory), [path.basename(staging)]);
  await fs.rm(staging, { recursive: true });
});
test('independent workers share both account and global slots, settlement is idempotent', async () => {
  const workers = [new WorkspaceQuota(), new WorkspaceQuota()];
  const uid = String(id());
  const limits = { maxConcurrent: 1, maxCalls: 30 };
  const responses = await Promise.allSettled(workers.map(worker => worker.reserveAmount(uid, 12000, limits)));
  assert.equal(responses.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(responses.find(r => r.status === 'rejected').reason.code, 'AI_BUSY');
  const { callId } = responses.find(r => r.status === 'fulfilled').value;
  const ledger = new AssistantQuotaService();
  assert.equal((await ledger.status(uid)).reservedTokens, 12000);
  const used = { totalTokens: 900, measured: true, reported: true, promptTokens: 800, completionTokens: 100 };
  for (const worker of workers) await worker.settle(uid, callId, used);
  const summary = await ledger.status(uid);
  assert.equal(summary.usedTokens, 900);
  assert.equal(summary.remainingTokens, 99100);
  assert.equal(await require('../models/AssistantUsage').countDocuments({ _id: callId }), 1);
  await assert.rejects(workers[0].reserveAmount(uid, 99101, limits), { code: 'AI_QUOTA_EXCEEDED' });
  const { callId: last } = await workers[1].reserveAmount(uid, 99100, limits);
  await assert.rejects(new WorkspaceQuota({ slots: 1 }).reserveAmount(String(id()), 1, limits), { code: 'AI_BUSY' });
  assert.equal((await ledger.status(uid)).blocked, true);
  await workers[0].settle(uid, last, { totalTokens: 99100, reported: true, measured: false,
    promptTokens: 99100, completionTokens: 0 });
  assert.equal((await ledger.status(uid)).usedTokens, 100000);
  await assert.rejects(ledger.assertAvailable(uid), { code: 'AI_QUOTA_EXCEEDED' });
});

// Set CLASSHUB_TEST_WORKER_PYTHON to the workspace venv to exercise the
// actual Python HTTP client and the Node gateway. No model is contacted.
if (process.env.CLASSHUB_TEST_WORKER_PYTHON) {
  test('worker and gateway agree on user, signed callbacks, streaming and empty 204 settlements', async () => {
    const { execFile } = require('node:child_process');
    const exec = require('node:util').promisify(execFile);
    const subject = String(id());
    const exercise = `
import asyncio, os
from types import SimpleNamespace
from open_webui.utils.classhub import reserve_classhub_completion

async def check():
    uid = os.environ["TEST_ACCOUNT"]
    user = SimpleNamespace(id=uid)
    request = {"input": "brief test", "model": "gpt-6.2-sol", "stream": True}
    allocation = await reserve_classhub_completion(user, request)
    assert request["max_output_tokens"] == 4096
    allocation.observe(b'data: {"response":{"usage":{"input_tokens":48,"output_tokens":22}}}\\n')
    assert await allocation.settle()
    assert allocation.settled
    retry = await reserve_classhub_completion(user, {"messages": [], "model": "test"})
    assert await retry.release()

asyncio.run(check())
`;
    const python = path.resolve(process.env.CLASSHUB_TEST_WORKER_PYTHON);
    await exec(python, ['-c', exercise], {
      cwd: path.resolve(__dirname, '../../apps/llm-workspace/backend'),
      env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1', CLASSHUB_MODE: 'true',
        LLM_GATEWAY_SECRET: process.env.LLM_GATEWAY_SECRET, TEST_ACCOUNT: subject,
        CLASSHUB_QUOTA_URL: url + '/api/llm/quota' }, timeout: 20000,
    });
    const status = await new AssistantQuotaService().status(subject);
    assert.equal(status.usedTokens, 70);
    assert.equal(status.reservedTokens, 0);
  });
}
