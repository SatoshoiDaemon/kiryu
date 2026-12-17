const { createHash } = require('node:crypto');
const { requiredXP } = require('./xp');

const XP_CURVE_VERSION = 2;
function legacyRequiredXP(level) { return 100 + 100 * level; }

function migrateProgress(level, xp) {
  if (!Number.isSafeInteger(level) || level < 0 || !Number.isSafeInteger(xp) || xp < 0) {
    throw new RangeError('Perfil de XP inválido para migração.');
  }
  const previousRequired = legacyRequiredXP(level);
  if (!Number.isSafeInteger(previousRequired)) throw new RangeError('Nível legado excede o limite seguro.');
  const nextRequired = requiredXP(level);
  // Round to the nearest whole XP, keeping the profile at its existing level.
  const numerator = BigInt(Math.min(xp, previousRequired - 1)) * BigInt(nextRequired);
  const denominator = BigInt(previousRequired);
  const nextXp = Math.min(nextRequired - 1, Number((2n * numerator + denominator) / (2n * denominator)));
  return { level, xp: nextXp };
}

async function migrateProfile(profile, UserXp, now = new Date()) {
  let current = profile;
  while (current && (current.xpCurveVersion == null || current.xpCurveVersion === 1)) {
    const migrated = migrateProgress(current.level, current.xp);
    const saved = await UserXp.findOneAndUpdate({
      _id: current._id, level: current.level, xp: current.xp, xpCurveVersion: { $in: [null, 1] },
    }, { $set: { ...migrated, xpCurveVersion: XP_CURVE_VERSION, xpMigration: {
      fromVersion: 1, toVersion: XP_CURVE_VERSION, previousXp: current.xp, migratedXp: migrated.xp, migratedAt: now,
    } } }, { returnDocument: 'after' });
    if (saved) return saved;
    current = await UserXp.findById(current._id);
  }
  if (current && current.xpCurveVersion !== XP_CURVE_VERSION) throw new Error('Versão de curva de XP desconhecida.');
  return current;
}

async function migrateAllProfiles(UserXp, AdminAudit) {
  const cursor = UserXp.find({ xpCurveVersion: { $in: [null, 1] } }).lean().cursor();
  let processed = 0;
  for await (const profile of cursor) {
    await migrateProfile(profile, UserXp);
    processed += 1;
  }
  // Counts include profiles migrated on a previous, interrupted startup.
  const groups = await UserXp.aggregate([
    { $match: { 'xpMigration.toVersion': XP_CURVE_VERSION } },
    { $group: { _id: '$guildId', count: { $sum: 1 } } },
  ]);
  for (const group of groups) {
    const id = createHash('sha256').update('xp-curve-v2:' + group._id).digest('hex').slice(0, 24);
    await AdminAudit.updateOne({ _id: id }, { $set: { guildId: group._id, actorId: 'system',
      operation: 'xp_curve_migration', details: { version: XP_CURVE_VERSION, migratedProfiles: group.count } },
      $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  }
  return { processed, migratedProfiles: groups.reduce((n, g) => n + g.count, 0) };
}
module.exports = { XP_CURVE_VERSION, legacyRequiredXP, migrateProgress, migrateProfile, migrateAllProfiles };
