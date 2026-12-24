const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const { AssistantQuotaService } = require('./AssistantQuotaService');
const Usage = require('../models/AssistantUsage');
const { AiError } = require('../utils/aiSecret');

// Fixed, atomically acquired slots work on standalone MongoDB too. No in-memory
// wait queue. An expired worker can only release the slot it originally held.
const Lease = mongoose.model('WorkspaceLease', new mongoose.Schema({
  _id: Number, callId: String, userId: String, expiresAt: Date,
}, { collection: 'workspace_leases', versionKey: false }));
class WorkspaceQuota {
  constructor({ leases = Lease, usage = Usage, account = new AssistantQuotaService(), slots = 8 } = {}) {
    this.leases = leases;
    this.usage = usage;
    this.account = account;
    this.slots = slots;
  }
  async reserveAmount(userId, amount, options) {
    const callId = randomUUID();
    const now = new Date();
    let lease;
    for (let id = 0; id < this.slots; id++) {
      try {
        lease = await this.leases.findOneAndUpdate(
          { _id: id, expiresAt: { $lte: now } },
          { $set: { userId, callId, expiresAt: new Date(now.getTime() + 600000) } },
          { upsert: true, new: true, maxTimeMS: 2500 },
        );
        if (lease) break;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    if (!lease) throw new AiError('AI_BUSY', 'AI 工作区繁忙，请稍后再试。', 409);
    try {
      return await this.account.reserveAmount(userId, amount, { ...options, callId });
    } catch (error) {
      await this.leases.deleteOne({ userId, callId });
      throw error;
    }
  }
  async settle(userId, callId, usage) {
    const lease = await this.leases.findOne({ userId, callId }).lean();
    if (!lease) return;
    await this.account.settle(userId, callId, usage);
    // A reservation fallback is a budget charge, never reported provider usage.
    const actual = usage.measured === true;
    await this.usage.updateOne({ _id: callId }, { $setOnInsert: {
      userId, model: 'LLM Workspace', source: 'workspace', reported: actual,
      promptTokens: actual ? usage.promptTokens : 0,
      completionTokens: actual ? usage.completionTokens : 0,
      totalTokens: actual ? usage.totalTokens : 0,
      state: usage.totalTokens === 0 ? 'failed' : 'completed',
    } }, { upsert: true });
    await this.leases.deleteOne({ _id: lease._id, userId, callId });
  }
}
module.exports = { WorkspaceQuota };
