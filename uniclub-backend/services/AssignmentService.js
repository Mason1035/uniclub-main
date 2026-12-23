const { randomUUID } = require('node:crypto');
const Assignment = require('../models/Assignment');
const User = require('../models/User');
const Roster = require('../models/EnrolledUser');
const { sharedStorageSettings } = require('./QuantificationStorageSettings');
const { AssignmentStorage, assignmentPrefix } = require('./storage/AssignmentStorage');
const { validateAssignment, validateSubmission } = require('../utils/assignmentPolicy');
const { assertId, assertFields, fail } = require('../utils/quantificationPolicy');

const OPERATION_MS = 10 * 60 * 1000;
const idOf = record => String(record._id);
const published = { state: 'published' };
const submissionIdOf = submission => submission.storageKey.split('/').at(-1).split('.')[0];

function ownSubmission(assignment, roster, userId) {
  return assignment.submissions.find(submission => (
    String(submission.rosterId) === idOf(roster) && String(submission.user) === userId
  ));
}

function submissionDto(submission) {
  if (!submission) return null;
  const { originalFilename, fileSize, submittedAt, withdrawalPending } = submission;
  return { id: submissionIdOf(submission), originalFilename, fileSize, submittedAt, withdrawalPending };
}

function assignmentDto(record) {
  const { _id, title, description, dueAt, allowedExtensions, maxSizeMb, createdAt, deleteFiles, state } = record;
  const status = state === 'published' ? (dueAt > new Date() ? 'open' : 'closed') : state;
  return { _id, title, description, dueAt, allowedExtensions, maxSizeMb, createdAt, status, deleteFiles };
}

class AssignmentService {
  constructor({
    storageFor = target => new AssignmentStorage(sharedStorageSettings.environment(), target),
    notifications,
  } = {}) {
    this.storageFor = storageFor;
    this.notifications = notifications;
  }

  get notice() {
    return this.notifications || require('./AssignmentNotifications');
  }

  async member(userId) {
    const account = await User.findById(userId).select('uniqueId isEnrolled').lean();
    const roster = account?.isEnrolled && await Roster.findOne({ uniqueId: account.uniqueId }).select('name uniqueId').lean();
    if (!roster) fail(403, '仅班级名单中的成员可以查看和提交作业。');
    return roster;
  }

  async get(id, filter = {}) {
    assertId(id);
    const assignment = await Assignment.findOne({ _id: id, ...filter }).lean();
    if (!assignment) fail(404, '作业已删除或不存在。');
    return assignment;
  }

  async withOperation(id, execute) {
    assertId(id);
    const now = new Date();
    const token = randomUUID();
    const assignment = await Assignment.findOneAndUpdate(
      { _id: id, 'operation.until': { $not: { $gt: now } }, uploads: { $not: { $elemMatch: { until: { $gt: now } } } } },
      { $set: { operation: { token, until: new Date(now.getTime() + OPERATION_MS) } } },
      { new: true },
    ).lean();
    if (!assignment) {
      if (!await Assignment.exists({ _id: id })) fail(404, '作业已删除或不存在。');
      fail(409, '这项作业正在处理其他操作，请稍后重试。');
    }
    const filter = { _id: id, 'operation.token': token };
    try {
      return await execute(assignment, filter);
    } finally {
      await Assignment.updateOne(filter, { $unset: { operation: 1 } }).catch(() => {
        console.error('[assignments] operation release deferred');
      });
    }
  }

  async list(userId, admin = false) {
    const roster = admin ? null : await this.member(userId);
    const fields = 'title description dueAt allowedExtensions maxSizeMb createdAt state deleteFiles';
    const records = await Assignment.find(admin ? {} : published)
      .select(roster ? `${fields} submissions` : fields).sort({ createdAt: -1 }).lean();
    return { assignments: records.map(record => {
      const item = assignmentDto(record);
      if (roster) item.submission = submissionDto(ownSubmission(record, roster, userId));
      return item;
    }) };
  }

  async create(input, actorId) {
    const data = validateAssignment(input);
    const storage = this.storageFor().target();
    const record = await Assignment.create({ ...data, storage, createdBy: actorId });
    try {
      return { assignment: await this.publish(idOf(record)) };
    } catch (error) {
      if (!error.status) console.error('[assignments] publication deferred');
      return {
        assignment: assignmentDto(record),
        warning: error.status ? error.message : '作业已保存，发布尚未完成。请在后台重试发布。',
      };
    }
  }

  async publish(id) {
    return this.withOperation(id, async (assignment, filter) => {
      if (assignment.state === 'published') return assignmentDto(assignment);
      if (assignment.state !== 'publishing') fail(409, '该作业正在删除。');
      await this.storageFor(assignment.storage).createDirectory(id);
      await this.notice.publishAssignmentNotification(assignment, assignment.createdBy);
      const saved = await Assignment.findOneAndUpdate(filter, { $set: published }, { new: true }).lean();
      if (!saved) fail(409, '发布状态已变化，请刷新后再试。');
      return assignmentDto(saved);
    });
  }

  async assertCanSubmit(id, userId) {
    const roster = await this.member(userId);
    const assignment = await this.get(id, published);
    if (assignment.dueAt <= new Date()) fail(409, '这项作业已截止。');
    if (assignment.submissions.some(submission => String(submission.rosterId) === idOf(roster))) {
      fail(409, '你已提交这项作业。');
    }
    return assignment;
  }

  async withSubmissionOperation(id, rosterId, condition, conflictMessage, execute) {
    const now = new Date();
    const token = randomUUID();
    // A reservation serializes one student's file changes and prevents
    // whole-assignment deletion while other students can keep working.
    const claim = await Assignment.updateOne({
      _id: id, ...published, ...condition,
      'operation.until': { $not: { $gt: now } },
      uploads: { $not: { $elemMatch: { rosterId, until: { $gt: now } } } },
    }, { $push: { uploads: { rosterId, token, until: new Date(now.getTime() + OPERATION_MS) } } });
    if (!claim.modifiedCount) fail(409, conflictMessage);
    const filter = { _id: id, 'uploads.token': token };
    try {
      return await execute(filter, token);
    } finally {
      await Assignment.updateOne(filter, { $pull: { uploads: { token } } }).catch(() => {
        console.error('[assignments] submission reservation release deferred');
      });
    }
  }

  async submit(id, userId, file) {
    const roster = await this.member(userId);
    const assignment = await this.get(id, published);
    const info = await validateSubmission(file, assignment);
    const rosterId = roster._id;
    const condition = { dueAt: { $gt: new Date() }, 'submissions.rosterId': { $ne: rosterId } };
    return this.withSubmissionOperation(id, rosterId, condition, '作业已截止、已提交或正在处理，请刷新后查看提交状态。', async (filter, token) => {
      const storageKey = `${assignmentPrefix(id)}${randomUUID()}.${info.extension}`;
      const storage = this.storageFor(assignment.storage);
      await storage.putFile(id, storageKey, file.path, info.fileSize);
      const submission = {
        originalFilename: info.originalFilename, fileSize: info.fileSize, storageKey,
        submittedAt: new Date(), user: userId, rosterId: roster._id, studentId: roster.uniqueId, name: roster.name,
      };
      // The object stays within the assignment's dedicated prefix even if
      // MongoDB fails after upload. Whole-assignment cleanup covers such files.
      const result = await Assignment.updateOne(
        { ...filter, ...published, 'submissions.rosterId': { $ne: rosterId } },
        { $push: { submissions: submission }, $pull: { uploads: { token } } },
      );
      if (!result.modifiedCount) fail(409, '提交状态已变化，请刷新后再试。');
      return submissionDto(submission);
    });
  }

  async withdraw(id, userId, input) {
    assertFields(input, ['submissionId']);
    if (typeof input.submissionId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(input.submissionId)) {
      fail(400, '提交记录无效，请刷新后再试。');
    }
    const roster = await this.member(userId);
    const assignment = await this.get(id, published);
    const submission = ownSubmission(assignment, roster, userId);
    if (!submission) return;
    if (submissionIdOf(submission) !== input.submissionId) fail(409, '提交记录已变化，请刷新后再试。');
    const now = new Date();
    if (!submission.withdrawalPending && assignment.dueAt <= now) fail(409, '作业已截止，无法撤回。');

    const match = { rosterId: roster._id, user: userId, storageKey: submission.storageKey };
    const condition = { submissions: { $elemMatch: match } };
    if (!submission.withdrawalPending) condition.dueAt = { $gt: now };
    return this.withSubmissionOperation(id, roster._id, condition, '提交已变化或正在处理，请刷新后再试。', async filter => {
      // Keep the receipt until COS confirms deletion. An interrupted withdrawal
      // can resume against the same file, even if the deadline has since passed.
      const started = await Assignment.updateOne(
        { ...filter, ...published, submissions: { $elemMatch: match } },
        { $set: { 'submissions.$[entry].withdrawalPending': true } },
        { arrayFilters: [{
          'entry.rosterId': match.rosterId, 'entry.user': match.user, 'entry.storageKey': match.storageKey,
        }] },
      );
      if (!started.matchedCount) fail(409, '提交记录已变化，请刷新后再试。');
      await this.storageFor(assignment.storage).deleteSubmission(id, submission.storageKey);
      const removed = await Assignment.updateOne({ ...filter, ...published }, { $pull: { submissions: match } });
      if (!removed.modifiedCount) fail(409, '撤回尚未完成，请刷新后重试。');
    });
  }

  async submissions(id) {
    const assignment = await this.get(id);
    const roster = await Roster.find().select('name uniqueId').sort({ uniqueId: 1 }).lean();
    const accounts = await User.find({ isEnrolled: true, uniqueId: { $in: roster.map(r => r.uniqueId) } }).select('uniqueId').lean();
    const registered = new Set(accounts.map(account => account.uniqueId));
    const submitted = new Map(assignment.submissions.map(submission => [String(submission.rosterId), submission]));
    const rows = roster.map(entry => ({
      id: idOf(entry), name: entry.name, studentId: entry.uniqueId,
      registered: registered.has(entry.uniqueId), submission: submissionDto(submitted.get(idOf(entry))),
    }));
    const current = new Set(rows.map(row => row.id));
    for (const [rosterId, submission] of submitted) {
      if (!current.has(rosterId)) rows.push({
        id: rosterId, name: submission.name, studentId: submission.studentId,
        registered: false, outsideRoster: true, submission: submissionDto(submission),
      });
    }
    return { assignment: assignmentDto(assignment), rows };
  }

  async download(id, userId, adminRowId) {
    const assignment = await this.get(id, published);
    const rosterId = adminRowId || idOf(await this.member(userId));
    assertId(rosterId);
    const submission = assignment.submissions.find(item => String(item.rosterId) === rosterId && (
      adminRowId || String(item.user) === userId
    ));
    if (!submission) fail(404, '没有可下载的提交。');
    if (submission.withdrawalPending) fail(409, '这份提交正在撤回，暂时无法下载。');
    return { url: await this.storageFor(assignment.storage).download(id, submission.storageKey, submission.originalFilename) };
  }

  async delete(id, input) {
    assertFields(input, ['deleteFiles']);
    if (typeof input.deleteFiles !== 'boolean') fail(400, '请选择是否同时删除云端文件。');
    return this.withOperation(id, async (assignment, filter) => {
      if (assignment.state === 'deleting' && assignment.deleteFiles !== input.deleteFiles) fail(409, '请沿用先前的云端清理选项。');
      const selection = { state: 'deleting', deleteFiles: input.deleteFiles };
      if (!(await Assignment.updateOne(filter, { $set: selection })).matchedCount) fail(409, '删除状态已变化，请刷新后再试。');
      if (input.deleteFiles) await this.storageFor(assignment.storage).deleteAssignment(id);
      await this.notice.removeAssignmentNotifications(id);
      if (!(await Assignment.deleteOne(filter)).deletedCount) fail(409, '删除未完成，请刷新后再试。');
    });
  }
}

module.exports = AssignmentService;
