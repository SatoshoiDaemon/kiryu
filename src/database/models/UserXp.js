const mongoose = require('mongoose');

const userXpSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  userId: { type: String, required: true },
  level: { type: Number, default: 0, min: 0 },
  xp: { type: Number, default: 0, min: 0 },
  rewardKeys: { type: [String], default: [] },
  // Missing versions and version 1 are legacy profiles.
  xpCurveVersion: { type: Number, default: 1 },
  xpMigration: { type: mongoose.Schema.Types.Mixed, default: undefined },
}, { timestamps: true, versionKey: false });

userXpSchema.index({ guildId: 1, userId: 1 }, { unique: true });
userXpSchema.index({ guildId: 1, level: -1, xp: -1 });

module.exports = mongoose.model('UserXp', userXpSchema);
