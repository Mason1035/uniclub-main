const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Roster = require('../models/EnrolledUser');
const { publishAssignmentNotification, removeAssignmentNotifications } = require('../services/AssignmentNotifications');
const { notificationFilter } = require('../utils/notificationPreferences');

test('assignment notices do not require a comment and remain independently visible', () => {
  const assignment = new Types.ObjectId();
  const recipient = new Types.ObjectId();
  const actor = new Types.ObjectId();
  const notice = new Notification({
    recipient, actor, type: 'assignment_opened', assignment, assignmentTitle: '实验报告',
  });
  assert.equal(notice.validateSync(), undefined);
  const invalidComment = new Notification({ recipient, actor, type: 'comment_reply' });
  assert.ok(invalidComment.validateSync().errors.comment);
  const filtered = notificationFilter(recipient, { commentNotifications: false });
  assert.equal(filtered.type, 'assignment_opened');
  assert.equal(filtered.recipient, recipient);
});

test('assignment fanout upserts one unread notice per enrolled account and cleanup targets only the assignment', async t => {
  const assignment = { _id: new Types.ObjectId(), title: '实验报告', createdAt: new Date() };
  const actor = new Types.ObjectId();
  const accounts = [{ _id: new Types.ObjectId() }, { _id: new Types.ObjectId() }];
  const lean = value => ({ select: () => ({ lean: async () => value }) });
  const roster = t.mock.method(Roster, 'find', () => lean([{ uniqueId: 'ST-1' }, { uniqueId: 'ST-2' }, { uniqueId: 'ST-3' }]));
  const users = t.mock.method(User, 'find', () => lean(accounts));
  t.mock.method(Notification, 'init', async () => Notification);
  const upsert = t.mock.method(Notification, 'bulkWrite', async () => ({}));
  const remove = t.mock.method(Notification, 'deleteMany', async () => ({}));

  await publishAssignmentNotification(assignment, actor);
  await publishAssignmentNotification(assignment, actor);
  assert.deepEqual(roster.mock.calls[0].arguments[0], {});
  assert.deepEqual(users.mock.calls[0].arguments[0], { uniqueId: { $in: ['ST-1', 'ST-2', 'ST-3'] }, isEnrolled: true });
  assert.deepEqual(upsert.mock.calls[0].arguments, upsert.mock.calls[1].arguments);
  const [operations, options] = upsert.mock.calls[0].arguments;
  assert.equal(options.ordered, false);
  assert.deepEqual(operations, accounts.map(({ _id: recipient }) => ({
    updateOne: {
      filter: { recipient, assignment: assignment._id },
      update: { $setOnInsert: {
        type: 'assignment_opened', actor, assignmentTitle: assignment.title,
        read: false, createdAt: assignment.createdAt, updatedAt: assignment.createdAt,
      } },
      upsert: true,
      timestamps: false,
    },
  })));

  await removeAssignmentNotifications(assignment._id);
  assert.deepEqual(remove.mock.calls[0].arguments[0], { type: 'assignment_opened', assignment: assignment._id });
});
