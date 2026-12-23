const mongoose = require('mongoose');

const submission = new mongoose.Schema({
  rosterId: { type: mongoose.Schema.Types.ObjectId, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, required: true },
  name: { type: String, required: true },
  studentId: { type: String, required: true },
  originalFilename: { type: String, required: true },
  fileSize: { type: Number, required: true },
  storageKey: { type: String, required: true },
  submittedAt: { type: Date, required: true },
  withdrawalPending: Boolean,
}, { _id: false });

const assignment = new mongoose.Schema({
  title: { type: String, required: true },
  description: { type: String, default: '' },
  dueAt: { type: Date, required: true },
  allowedExtensions: { type: [String], required: true },
  maxSizeMb: { type: Number, required: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  state: { type: String, enum: ['publishing', 'published', 'deleting'], default: 'publishing' },
  storage: { bucket: String, region: String },
  deleteFiles: Boolean,
  operation: { token: String, until: Date },
  uploads: [{
    _id: false,
    rosterId: mongoose.Schema.Types.ObjectId,
    token: String,
    until: Date,
  }],
  submissions: { type: [submission], default: [] },
}, { timestamps: true });

assignment.index({ createdAt: -1 });
module.exports = mongoose.model('Assignment', assignment);
