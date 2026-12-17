const { requiredXP, cumulativeXP, totalXP, setTotalXp, addXp, removeXp } = require('../src/modules/xp');
const { migrateProgress, migrateProfile, migrateAllProfiles } = require('../src/modules/xpMigration');

const formula = (level) => level <= 100 ? 100 + 40 * level
  : level <= 300 ? 4100 + 120 * (level - 100)
    : Math.round(28100 + 120 * (level - 300) + 0.6 * (level - 300) ** 2);

test.each([[0, 100], [100, 4100], [101, 4220], [299, 27980], [300, 28100], [301, 28221], [302, 28342], [350, 35600], [400, 46100], [1000, 406100]])(
  'limiar conhecido do nível %i', (level, expected) => expect(requiredXP(level)).toBe(expected),
);
test('curva contínua nos segmentos, crescente e arredondada conforme a fórmula', () => {
  for (let level = 0; level < 5000; level++) {
    expect(requiredXP(level)).toBe(formula(level));
    expect(requiredXP(level + 1)).toBeGreaterThan(requiredXP(level));
  }
});
test('acumulado soma os limiares arredondados e a conversão é inversa', () => {
  let sum = 0;
  for (let level = 0; level <= 1100; level++) {
    expect(cumulativeXP(level)).toBe(sum);
    expect(setTotalXp({}, sum)).toMatchObject({ level, xp: 0 });
    const partial = requiredXP(level) - 1;
    expect(setTotalXp({}, sum + partial)).toMatchObject({ level, xp: partial });
    expect(totalXP({ level, xp: partial })).toBe(sum + partial);
    sum += requiredXP(level);
  }
  expect(() => setTotalXp({}, Number.MAX_SAFE_INTEGER + 1)).toThrow();
});
test('concessão e remoção atravessam segmentos e respeitam o total', () => {
  const start = { level: 99, xp: requiredXP(99) - 10 };
  const amount = requiredXP(100) + requiredXP(101) + 30;
  const gained = addXp(start, amount);
  expect(gained).toMatchObject({ level: 102, xp: 20, levelsGained: 3 });
  expect(removeXp(gained, amount)).toMatchObject({ ...start, levelsLost: 3, xpRemoved: amount });
  expect(removeXp(start, Number.MAX_SAFE_INTEGER)).toMatchObject({ level: 0, xp: 0, xpRemoved: totalXP(start) });
});
test('migração preserva nível e proporção com arredondamento limitado', () => {
  expect(migrateProgress(100, 5050)).toEqual({ level: 100, xp: 2050 });
  for (const level of [0, 1, 25, 100, 300, 400, 1000]) {
    const old = 100 + 100 * level;
    for (const xp of [0, 1, Math.floor(old / 2), old - 1, old + 20]) {
      const result = migrateProgress(level, xp);
      expect(result.level).toBe(level);
      expect(result.xp).toBeLessThan(requiredXP(level));
      expect(Math.abs(result.xp - Math.min(xp / old, 1) * requiredXP(level))).toBeLessThanOrEqual(requiredXP(level) / old + 1);
    }
  }
});
test('migração concorrente usa comparação e troca e não reaplica', async () => {
  let stored = { _id: 'a', level: 100, xp: 5050 };
  let updates = 0;
  const model = {
    findOneAndUpdate: jest.fn(async (filter, update) => {
      if (stored.xpCurveVersion === 2 || stored.xp !== filter.xp) return null;
      updates++;
      stored = { ...stored, ...update.$set };
      return { ...stored };
    }),
    findById: async () => ({ ...stored }),
  };
  const legacy = { ...stored };
  await Promise.all([migrateProfile(legacy, model), migrateProfile(legacy, model)]);
  await migrateProfile(stored, model);
  expect(updates).toBe(1);
  expect(stored).toMatchObject({ level: 100, xp: 2050, xpCurveVersion: 2, xpMigration: { previousXp: 5050, migratedXp: 2050 } });
});
test('migração retomável registra contagem por guilda sem notificações', async () => {
  const profile = { _id: 'a', guildId: 'g', level: 100, xp: 5050, xpCurveVersion: 1 };
  const model = {
    find: () => ({ lean: () => ({ cursor: async function* () { yield profile; } }) }),
    findOneAndUpdate: async (_filter, update) => ({ ...profile, ...update.$set }),
    aggregate: async () => [{ _id: 'g', count: 1 }],
  };
  const audit = { updateOne: jest.fn() };
  expect(await migrateAllProfiles(model, audit)).toEqual({ processed: 1, migratedProfiles: 1 });
  expect(audit.updateOne).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    $set: expect.objectContaining({ operation: 'xp_curve_migration', details: { version: 2, migratedProfiles: 1 } }),
  }), { upsert: true });
});
