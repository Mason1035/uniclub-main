const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const RealAnnouncement = require('../models/Announcement');
const id = '111111111111111111111111';
let rows, saved, update;
const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
  if (key === '$or') return value.some(part => matches(row, part));
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.entries(value).every(([op, expected]) => op === '$lte' ? row[key] <= expected : op === '$gt' && row[key] > expected);
  }
  return row[key] === value;
});
const model = {
  findOne(filter) {
    let found = rows.filter(row => matches(row, filter));
    return { sort() { found.sort((a, b) => b.publishedAt - a.publishedAt); return this; }, lean: async () => found[0] || null };
  },
  async create(value) { saved = value; return { _id: id, ...value, populate: async () => {} }; },
  findByIdAndUpdate(key, value) {
    update = value;
    return { populate: async () => ({ _id: key, ...rows[0], ...value.$set, popupVersion: (rows[0]?.popupVersion ?? 0) + (value.$inc?.popupVersion || 0) }) };
  },
};
const filename = require.resolve('../models/Announcement');
require.cache[filename] = { id: filename, filename, loaded: true, exports: model };
const publicRouter = require('../routes/announcementRouter');
const adminRouter = require('../routes/admin/announcements');
async function request(router, path, method = 'get', body = {}) {
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]);
  assert.ok(route, `${method} ${path} must exist`);
  let status = 200, payload;
  const headers = {};
  const res = { set(key, value) { headers[key] = value; return this; }, status(value) { status = value; return this; }, json(value) { payload = value; return this; } };
  await route.route.stack.at(-1).handle({ body, params: { id }, query: {}, adminUser: { _id: id } }, res);
  return { status, body: payload, headers };
}
beforeEach(() => {
  rows = [{ _id: id, title: '班级公告', body: '**请注意** https://example.com', level: 'info', bodyFormat: 'markdown', popupEnabled: true, popupVersion: 2,
    isPublished: true, publishedAt: new Date(Date.now() - 1000), expiresAt: null, author: { name: 'private author', email: 'private@example.com' } }];
  saved = update = undefined;
});
test('old announcements remain plain text with popup disabled by default', () => {
  const row = new RealAnnouncement({ title: '旧公告', body: '普通正文', author: new mongoose.Types.ObjectId() });
  assert.equal(row.popupEnabled, false); assert.equal(row.popupVersion, 0); assert.equal(row.bodyFormat, 'plain');
});
test('public popup returns only the latest enabled published current notice without author data', async () => {
  rows.push({ ...rows[0], _id: '222222222222222222222222', publishedAt: new Date(), title: '最新公告' });
  const response = await request(publicRouter, '/popup');
  assert.equal(response.status, 200); assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.body.announcement.title, '最新公告');
  assert.equal(response.body.announcement.popupVersion, 2); assert.equal(response.body.announcement.bodyFormat, 'markdown');
  assert.equal(JSON.stringify(response.body).includes('private'), false);
});
test('disabled, draft, future and expired announcements never become public popups', async () => {
  for (const patch of [{ popupEnabled: false }, { isPublished: false }, { publishedAt: new Date(Date.now() + 60000) }, { expiresAt: new Date(Date.now() - 1000) }]) {
    const original = rows[0]; rows = [{ ...original, ...patch }];
    assert.equal((await request(publicRouter, '/popup')).body.announcement, null);
    rows = [original];
  }
  rows = []; assert.equal((await request(publicRouter, '/popup')).body.announcement, null);
});
test('admin create saves popup controls and rich text in the existing announcement', async () => {
  const response = await request(adminRouter, '/', 'post', { title: '新公告', body: '**加粗**', bodyFormat: 'markdown', popupEnabled: true });
  assert.equal(response.status, 201); assert.equal(saved.popupEnabled, true); assert.equal(saved.bodyFormat, 'markdown');
  assert.equal(response.body.announcement.popupEnabled, true);
});
test('admin can disable a popup and explicitly remind read visitors with an atomic revision', async () => {
  await request(adminRouter, '/:id', 'put', { popupEnabled: false });
  assert.equal(update.$set.popupEnabled, false); assert.equal(update.$inc, undefined);
  const response = await request(adminRouter, '/:id', 'put', { popupEnabled: true, renewPopup: true });
  assert.deepEqual(update.$inc, { popupVersion: 1 }); assert.equal(response.body.announcement.popupVersion, 3);
  delete rows[0].popupVersion;
  assert.equal((await request(publicRouter, '/popup')).body.announcement.popupVersion, 0);
  assert.equal((await request(adminRouter, '/:id', 'put', { renewPopup: true })).body.announcement.popupVersion, 1);
});
test('invalid popup fields and client-selected revisions cannot be saved', async () => {
  for (const body of [{ popupEnabled: 'true' }, { bodyFormat: 'html' }, { renewPopup: 'yes' }, { popupVersion: 99 }]) {
    assert.equal((await request(adminRouter, '/:id', 'put', body)).status, 400);
    assert.equal(update, undefined);
  }
});
