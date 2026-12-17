const { randomInt } = require('node:crypto');
const { GuildConfig, UserXp, AdminAudit } = require('../database');
const { createHash } = require('node:crypto');
const rules = require('./xp');
const { XP_CURVE_VERSION, migrateProfile } = require('./xpMigration');

const queues = new Map();

function serialize(key, operation) {
  const previous = queues.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  queues.set(key, current);
  return current.finally(() => {
    if (queues.get(key) === current) queues.delete(key);
  });
}

async function getGuildConfig(guildId) {
  let document = await GuildConfig.findById(guildId);
  if (document) return document;
  try {
    document = await GuildConfig.create({ _id: guildId });
    return document;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return GuildConfig.findById(guildId);
  }
}

async function getOrCreateProfile(guildId, userId) {
  let profile = await UserXp.findOne({ guildId, userId });
  if (!profile) {
    try {
      profile = await UserXp.create({ guildId, userId, level: 0, xp: 0, xpCurveVersion: XP_CURVE_VERSION });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      profile = await UserXp.findOne({ guildId, userId });
    }
  }
  return migrateProfile(profile, UserXp);
}

function getMultiplier(member, guildConfig) {
  if (!member?.roles?.cache || guildConfig.buffs.length === 0) return 1;
  const roleIds = new Set(member.roles.cache.keys());
  const multipliers = guildConfig.buffs
    .filter((buff) => roleIds.has(buff.roleId))
    .map((buff) => Number(buff.multiplier))
    .filter((value) => Number.isFinite(value) && value >= 1);
  if (multipliers.length === 0) return 1;
  return guildConfig.stackBuffs
    ? Math.min(1000, multipliers.reduce((total, value) => total * value, 1))
    : Math.max(...multipliers);
}

async function getProfile(guildId, userId) {
  const profile = await getOrCreateProfile(guildId, userId);
  return { level: profile.level, xp: profile.xp };
}

async function updateProfile(guildId, userId, operation) {
  return serialize(guildId + ':' + userId, async () => {
    for (;;) {
      const profile = await getOrCreateProfile(guildId, userId);
      const previousLevel = profile.level;
      const result = operation({ level: profile.level, xp: profile.xp });
      const saved = await UserXp.findOneAndUpdate({ _id: profile._id, level: profile.level, xp: profile.xp, xpCurveVersion: XP_CURVE_VERSION },
        { $set: { level: result.level, xp: result.xp } }, { returnDocument: 'after' });
      if (saved) return { ...result, previousLevel, level: saved.level, xp: saved.xp };
    }
  });
}

async function grantXp(guildId, userId, amount, member = null, { applyBuff = true, guildConfig: providedConfig = null } = {}) {
  const guildConfig = applyBuff ? (providedConfig || await getGuildConfig(guildId)) : null;
  const multiplier = guildConfig ? getMultiplier(member, guildConfig) : 1;
  const baseXp = Math.max(0, Math.floor(Number(amount) || 0));
  const xpAdded = Math.floor(baseXp * multiplier);
  const result = await updateProfile(guildId, userId, (profile) => rules.addXp(profile, xpAdded));
  return { ...result, baseXp, multiplier };
}

async function grantGiveawayXp(guildId, userId, amount, operationId) {
  if (!Number.isSafeInteger(amount) || amount < 1) throw new RangeError('XP inválido.');
  for (;;) {
    const profile = await getOrCreateProfile(guildId, userId);
    if (profile.rewardKeys?.includes(operationId)) break;
    const result = rules.addXp(profile, amount);
    const saved = await UserXp.findOneAndUpdate({
      _id: profile._id, level: profile.level, xp: profile.xp, xpCurveVersion: XP_CURVE_VERSION, rewardKeys: { $ne: operationId },
    }, { $set: { level: result.level, xp: result.xp }, $addToSet: { rewardKeys: operationId } }, { returnDocument: 'after' });
    if (saved) break;
  }
  const auditId = createHash('sha256').update(operationId).digest('hex').slice(0, 24);
  await AdminAudit.updateOne({ _id: auditId }, { $setOnInsert: {
    guildId, actorId: userId, targetId: userId, operation: 'giveaway_xp', details: { amount, operationId },
  } }, { upsert: true });
}

async function subtractXp(guildId, userId, amount) {
  return updateProfile(guildId, userId, (profile) => rules.removeXp(profile, amount));
}

async function grantLevels(guildId, userId, count) {
  return updateProfile(guildId, userId, (profile) => rules.addLevels(profile, count));
}

async function subtractLevels(guildId, userId, count) {
  return updateProfile(guildId, userId, (profile) => rules.removeLevels(profile, count));
}

async function setTotalXp(guildId, userId, totalXp) {
  return updateProfile(guildId, userId, (profile) => rules.setTotalXp(profile, totalXp));
}

async function setLevel(guildId, userId, level) {
  return updateProfile(guildId, userId, (profile) => rules.setLevel(profile, level));
}

async function awardMessageXp(guildId, userId, member, channelId, cooldowns, now = Date.now(), { guildConfig: providedConfig = null } = {}) {
  const guildConfig = providedConfig || await getGuildConfig(guildId);
  const settings = guildConfig.messageXp;
  if (settings.excludedChannelIds.includes(channelId)) return null;
  if (!cooldowns.canAward(guildId + ':' + userId, settings.cooldownMs, now)) return null;
  const amount = randomInt(settings.min, settings.max + 1);
  const result = await grantXp(guildId, userId, amount, member, { guildConfig });
  return { ...result, levelUp: {
    enabled: guildConfig.levelUp?.enabled !== false,
    message: guildConfig.levelUp?.message || '',
    channelId: guildConfig.levelUp?.channelId || '',
  } };
}

async function awardVoiceXp(guildId, userId, member, { guildConfig: providedConfig = null } = {}) {
  const guildConfig = providedConfig || await getGuildConfig(guildId);
  const amount = randomInt(guildConfig.voiceXp.min, guildConfig.voiceXp.max + 1);
  const result = await grantXp(guildId, userId, amount, member, { guildConfig });
  return { ...result, levelUp: {
    enabled: guildConfig.levelUp?.enabled !== false,
    message: guildConfig.levelUp?.message || '',
    channelId: guildConfig.levelUp?.channelId || '',
  } };
}

module.exports = {
  getGuildConfig,
  getMultiplier,
  getProfile,
  grantXp, grantGiveawayXp,
  subtractXp,
  grantLevels,
  subtractLevels,
  setTotalXp,
  setLevel,
  awardMessageXp,
  awardVoiceXp,
};
