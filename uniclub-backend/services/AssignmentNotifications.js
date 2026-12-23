const Notification = require('../models/Notification');
const User = require('../models/User');
const Roster = require('../models/EnrolledUser');

async function publishAssignmentNotification(assignment, actorId) {
  const roster = await Roster.find({}).select('uniqueId').lean();
  if (!roster.length) return;

  const recipients = await User.find({
    uniqueId: { $in: roster.map(entry => entry.uniqueId) },
    isEnrolled: true,
  }).select('_id').lean();
  if (!recipients.length) return;

  await Notification.init();
  const createdAt = assignment.createdAt || new Date();
  await Notification.bulkWrite(recipients.map(({ _id: recipient }) => ({
    updateOne: {
      filter: { recipient, assignment: assignment._id },
      update: { $setOnInsert: {
        type: 'assignment_opened',
        actor: actorId,
        assignmentTitle: assignment.title,
        read: false,
        createdAt,
        updatedAt: createdAt,
      } },
      upsert: true,
      timestamps: false,
    },
  })), { ordered: false });
}

function removeAssignmentNotifications(assignmentId) {
  return Notification.deleteMany({ type: 'assignment_opened', assignment: assignmentId });
}

module.exports = { publishAssignmentNotification, removeAssignmentNotifications };
