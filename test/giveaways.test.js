const service = require('../src/modules/giveawayService');
const settings = { enabled: true, channelId: 'channel', timezone: 'America/Sao_Paulo',
  startDate: '2026-12-18', times: ['12:00'], closeTime: '22:00', weekdays: [0, 1, 2, 3, 4, 5, 6] };
const rewards = [
  { key: 'xp', name: 'XP', type: 'xp', min: 10, max: 10, weight: 2, winners: 1, enabled: true, delivery: 'automatic' },
  { key: 'f', name: 'Fragmentos', type: 'fragments', min: 20, max: 30, weight: 3, winners: 2, enabled: true, delivery: 'automatic' },
];

test('agenda começa em 18 de dezembro ao meio-dia de São Paulo e respeita encerramento', () => {
  expect(service.occurrences(settings, new Date('2026-12-17T16:00:00Z'))).toEqual([]);
  const [slot] = service.occurrences(settings, new Date('2026-12-18T15:00:00Z'));
  expect(slot.startsAt.toISOString()).toBe('2026-12-18T15:00:00.000Z');
  expect(slot.endsAt.toISOString()).toBe('2026-12-19T01:00:00.000Z');
  expect(service.occurrences(settings, new Date('2026-12-19T01:00:00Z'))).toEqual([]);
});
test('agenda permite múltiplos horários sem duplicar horários repetidos e duração atravessa meia-noite', () => {
  const slots = service.occurrences({ ...settings, times: ['12:00', '16:00', '16:00'] }, new Date('2026-12-18T20:00:00Z'));
  expect(slots.map((s) => s.time)).toEqual(['12:00', '16:00']);
  expect(service.occurrences({ ...settings, times: ['23:00'], durationMinutes: 120 }, new Date('2026-12-19T03:00:00Z'))).toHaveLength(1);
  expect(service.occurrences({ ...settings, weekdays: [0] }, new Date('2026-12-18T16:00:00Z'))).toEqual([]);
});
test('cargos obrigatórios são independentes dos benefícios', () => {
  const e = { requiredRoleIds: ['r'], roleEntries: [{ roleId: 'a', entries: 3 }, { roleId: 'b', entries: 5 }] };
  expect(service.entriesForRoles(['a', 'b'], e)).toBe(0);
  expect(service.entriesForRoles(['r'], e)).toBe(1);
  expect(service.entriesForRoles(['r', 'a', 'b'], e)).toBe(5);
  expect(service.entriesForRoles(['r', 'a', 'b'], { ...e, cumulative: true })).toBe(8);
});
test('seleção ponderada não repete vencedores e respeita exclusões', () => {
  const random = () => 0;
  expect(service.weightedWinners([{ userId: 'a', weight: 5 }, { userId: 'b', weight: 1 }, { userId: 'a', weight: 5 }], 3, [], random)).toEqual(['a', 'b']);
  expect(service.weightedWinners([{ userId: 'a', weight: 2 }], 1, ['a'], random)).toEqual([]);
  expect(service.selectReward(rewards, (min, max) => max - 1)).toMatchObject({ key: 'f', quantity: 30 });
  expect(service.selectReward(rewards, (min) => min)).toMatchObject({ key: 'xp', quantity: 10 });
});
test('interface usa container e controles persistentes para legado e automático', () => {
  const payload = service.giveawayPayload({ _id: 'abc', prize: 'Prêmio', winnerCount: 2, entrants: ['1', '2'], entryWeights: { 1: 4 }, endsAt: new Date() });
  const json = payload.components[0].toJSON();
  expect(json.type).toBe(17);
  expect(JSON.stringify(json)).toContain('Entradas');
  expect(JSON.stringify(json)).toContain('giveaway:leave:abc');
});
test('catálogo e agenda recusam valores inválidos e oferecem templates desabilitados', () => {
  const config = require('../src/modules/giveawayConfig');
  expect(config.rewardTemplates().every((r) => !r.enabled)).toBe(true);
  expect(() => config.parseCatalog(JSON.stringify([{ ...rewards[0], type: 'races' }]))).toThrow();
  expect(() => config.assertReady({ ...settings, rewards: [] })).toThrow();
  expect(() => config.parseBenefits('invalid=3')).toThrow();
  expect(() => config.parseSchedule({ times: '25:00', weekdays: '1', closeTime: '22:00', startDate: '2026-12-18', title: 'Dia' })).toThrow();
});
