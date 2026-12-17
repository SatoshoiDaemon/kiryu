const { requiredXP, cumulativeXP } = require('../src/modules/xp');
const { legacyRequiredXP, migrateProgress } = require('../src/modules/xpMigration');

const levels = [10, 25, 50, 100, 150, 200, 300, 350, 400, 500, 600, 700, 800, 900, 1000];
const legacyTotal = (level) => 50 * level * (level + 1);
const format = (n) => n.toLocaleString('pt-BR');
const percent = (oldValue, newValue) => ((newValue / oldValue - 1) * 100).toFixed(2).replace('.', ',') + '%';
function report() {
  return [
    '| Nível | Próximo antigo | Próximo novo | Diferença | Acumulado antigo | Acumulado novo | Diferença |',
    '|---:|---:|---:|---:|---:|---:|---:|',
    ...levels.map((level) => {
      const old = legacyRequiredXP(level), next = requiredXP(level);
      const oldTotal = legacyTotal(level), nextTotal = cumulativeXP(level);
      return '| ' + [format(level), format(old), format(next), percent(old, next), format(oldTotal), format(nextTotal), percent(oldTotal, nextTotal)].join(' | ') + ' |';
    }),
  ].join('\n');
}

async function profileImpact() {
  const mongoose = require('mongoose');
  const config = require('../src/config');
  const { createTlsOptions } = require('../src/database');
  try {
    await mongoose.connect(config.mongoUri, { dbName: config.mongoDbName, ...createTlsOptions(), serverSelectionTimeoutMS: 15000 });
    const collection = mongoose.connection.db.collection('userxps');
    const summary = { legacy: 0, current: 0, invalid: 0, levelBands: {}, maxRoundingErrorXp: 0, partialXpDecreases: 0, partialXpIncreases: 0, partialXpUnchanged: 0, totalPreviousPartialXp: 0, totalMigratedPartialXp: 0 };
    for await (const p of collection.find({}, { projection: { level: 1, xp: 1, xpCurveVersion: 1 } })) {
      if (p.xpCurveVersion === 2) { summary.current++; continue; }
      if (p.xpCurveVersion != null && p.xpCurveVersion !== 1) { summary.invalid++; continue; }
      try {
        const next = migrateProgress(p.level, p.xp);
        const band = p.level < 100 ? '0–99' : p.level < 300 ? '100–299' : p.level < 400 ? '300–399' : '400+';
        summary.legacy++;
        summary.totalPreviousPartialXp += p.xp;
        summary.totalMigratedPartialXp += next.xp;
        if (next.xp < p.xp) summary.partialXpDecreases++;
        else if (next.xp > p.xp) summary.partialXpIncreases++;
        else summary.partialXpUnchanged++;
        summary.levelBands[band] = (summary.levelBands[band] || 0) + 1;
        summary.maxRoundingErrorXp = Math.max(summary.maxRoundingErrorXp, Math.abs(next.xp - p.xp / legacyRequiredXP(p.level) * requiredXP(p.level)));
      } catch { summary.invalid++; }
    }
    return summary;
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) {
  if (process.argv.includes('--profiles')) profileImpact().then((summary) => console.log(JSON.stringify(summary, null, 2)))
    .catch((error) => { console.error(error.name); process.exitCode = 1; });
  else console.log(report());
}
module.exports = { report, legacyTotal, profileImpact };
