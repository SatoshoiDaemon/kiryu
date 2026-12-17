// Run with XP_TEST_MONGO_URI pointing to a disposable loopback MongoDB.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { UserXp, AdminAudit } = require('../src/database');
const { migrateAllProfiles } = require('../src/modules/xpMigration');
const { grantXp, grantGiveawayXp } = require('../src/modules/xpService');
const { totalXP } = require('../src/modules/xp');

async function validate() {
  const uri = process.env.XP_TEST_MONGO_URI;
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(uri || '')) throw new Error('Use somente MongoDB local temporário.');
  const dbName = 'kiryu_xp_test_' + randomUUID().replaceAll('-', '');
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 5000 });
  try {
    await UserXp.createIndexes();
    await UserXp.collection.insertMany([
      { guildId: 'g', userId: 'a', level: 100, xp: 5050 },
      { guildId: 'g', userId: 'b', level: 400, xp: 20050, xpCurveVersion: 1 },
    ]);
    await migrateAllProfiles(UserXp, AdminAudit);
    assert.deepEqual(
      (await UserXp.findOne({ userId: 'a' }).lean()).xpMigration.previousXp, 5050);
    const a = await UserXp.findOne({ userId: 'a' }).lean();
    const b = await UserXp.findOne({ userId: 'b' }).lean();
    assert.deepEqual([a.level, a.xp, a.xpCurveVersion], [100, 2050, 2]);
    assert.deepEqual([b.level, b.xp, b.xpCurveVersion], [400, 23050, 2]);
    assert.deepEqual(await migrateAllProfiles(UserXp, AdminAudit), { processed: 0, migratedProfiles: 2 });
    assert.equal(await AdminAudit.countDocuments({ operation: 'xp_curve_migration' }), 1);
    await UserXp.collection.insertOne({ guildId: 'g', userId: 'c', level: 100, xp: 5050 });
    await Promise.all([
      migrateAllProfiles(UserXp, AdminAudit),
      grantXp('g', 'c', 25, null, { applyBuff: false }),
      grantGiveawayXp('g', 'c', 50, 'test-giveaway'),
      grantGiveawayXp('g', 'c', 50, 'test-giveaway'),
    ]);
    const profile = await UserXp.findOne({ userId: 'c' }).lean();
    assert.deepEqual([profile.level, profile.xp, profile.xpCurveVersion], [100, 2125, 2]);
    assert.deepEqual(profile.rewardKeys, ['test-giveaway']);
    assert.equal(totalXP(profile), totalXP({ level: 100, xp: 2050 }) + 75);
    assert.equal(await AdminAudit.countDocuments({ operation: 'giveaway_xp' }), 1);
    console.log('Migração, concorrência, auditoria e sorteios validados em MongoDB local.');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
validate().catch((error) => { console.error(error.message); process.exitCode = 1; });
