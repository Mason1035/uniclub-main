const { normalizeRole } = require('../utils/roles');

// ClassHub currently has one class roster per instance. Teachers can operate
// roll call without a student roster entry. Other callers must still be in
// the live roster: isEnrolled alone does not prove current membership.
function createRandomCallMembersService({
  UserModel = require('../models/User'),
  RosterModel = require('../models/EnrolledUser'),
} = {}) {
  return async userId => {
    const [account, rosterIds] = await Promise.all([
      UserModel.findById(userId).select('uniqueId isEnrolled role').lean(),
      RosterModel.distinct('uniqueId'),
    ]);
    const currentIds = rosterIds.filter(id => typeof id === 'string' && id.trim());
    const teacher = normalizeRole(account) === 'teacher';
    const member = account?.isEnrolled === true && currentIds.includes(account.uniqueId);
    if (!teacher && !member) {
      throw Object.assign(new Error('仅当前班级成员或老师可以使用随机点名。'), { status: 403 });
    }

    // Deliberately no isAdmin filter: student administrators belong to the
    // same pool as every other current class member. Never load avatar data
    // or account secrets just to return the existing image endpoint.
    const users = await UserModel.find({
      isEnrolled: true,
      uniqueId: { $in: currentIds },
    }).select('_id name profile.avatar.contentType').sort({ _id: 1 }).lean();

    return users.filter(user => user._id && typeof user.name === 'string' && user.name.trim())
      .map(user => ({
        id: String(user._id),
        name: user.name.trim(),
        avatar: ['image/jpeg', 'image/png', 'image/webp'].includes(user.profile?.avatar?.contentType)
          ? `/api/users/avatar/${user._id}` : null,
      }));
  };
}

module.exports = { createRandomCallMembersService };
