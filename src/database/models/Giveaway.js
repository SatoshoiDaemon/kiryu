const mongoose = require('mongoose');

const giveawaySchema = new mongoose.Schema({
  guildId: { type: String, required: true, index: true },
  channelId: { type: String, required: true },
  messageId: { type: String, required: true, unique: true },
  hostId: { type: String, required: true },
  prize: { type: String, required: true, maxlength: 180 },
  winnerCount: { type: Number, required: true, min: 1, max: 25 },
  entrants: { type: [String], default: [] },
  entryWeights: { type: mongoose.Schema.Types.Mixed, default: {} },
  eligibility: { type: mongoose.Schema.Types.Mixed, default: null },
  occurrenceKey: { type: String },
  scheduledAt: { type: Date },
  publishLeaseUntil: { type: Date, default: null },
  reward: { type: mongoose.Schema.Types.Mixed, default: null },
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  deliveries: { type: [new mongoose.Schema({
    userId: String, state: { type: String, default: 'pending' },
    dmSent: { type: Boolean, default: false }, logSent: { type: Boolean, default: false },
  }, { _id: false })], default: [] },
  endsAt: { type: Date, required: true, index: true },
  requiredRoleId: { type: String, default: '' },
  status: { type: String, enum: ['publishing', 'active', 'ending', 'ended', 'cancelled'], default: 'active', index: true },
  endingLeaseUntil: { type: Date, default: null },
  winners: { type: [String], default: [] },
  endedAt: { type: Date, default: null },
  announcementSentAt: { type: Date, default: null },
  rerolls: { type: Number, default: 0 },
}, { timestamps: true, versionKey: false });

giveawaySchema.index({ guildId: 1, status: 1, endsAt: 1 });
giveawaySchema.index({ occurrenceKey: 1 }, { unique: true, sparse: true });
module.exports = mongoose.model('Giveaway', giveawaySchema);
