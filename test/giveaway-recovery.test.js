const { Giveaway, GuildConfig } = require('../src/database');
const service = require('../src/modules/giveawayService');
const xp = require('../src/modules/xpService');
const economy = require('../src/modules/economyService');

afterEach(() => jest.restoreAllMocks());
test('ocorrência já persistida não é recriada após reinício', async () => {
  jest.spyOn(GuildConfig, 'findById').mockReturnValue({ lean: async () => ({ giveaways: { enabled: true, auto: {
    enabled: true, channelId: 'c', startDate: '2026-12-18', times: ['12:00', '16:00'], closeTime: '22:00',
    rewards: [{ key: 'xp', name: 'XP', type: 'xp', min: 1, max: 1, weight: 1, winners: 1, enabled: true, delivery: 'automatic' }],
  } } }) });
  const existing = new Set();
  jest.spyOn(Giveaway, 'exists').mockImplementation(async ({ occurrenceKey }) => existing.has(occurrenceKey));
  const create = jest.spyOn(Giveaway, 'create').mockImplementation(async (doc) => { existing.add(doc.occurrenceKey); return doc; });
  const client = { user: { id: 'bot' } };
  const now = new Date('2026-12-18T20:00:00Z');
  await service.scheduleGiveaways(client, now);
  await service.scheduleGiveaways(client, now);
  expect(create).toHaveBeenCalledTimes(2);
  expect(existing.size).toBe(2);
});
test('entregas automáticas reutilizam serviços e IDs estáveis em recuperações', async () => {
  const grantXp = jest.spyOn(xp, 'grantGiveawayXp').mockResolvedValue();
  const grantBalance = jest.spyOn(economy, 'grantGiveawayBalance').mockResolvedValue();
  const update = jest.spyOn(Giveaway, 'updateOne').mockResolvedValue({});
  for (const type of ['xp', 'fragments', 'orbs']) {
    const g = { _id: type, guildId: 'g', reward: { type, resourceId: 'gold', quantity: 42, delivery: 'automatic' },
      deliveries: [{ userId: 'u', state: 'pending' }] };
    await service.deliverRewards({}, g);
    await service.deliverRewards({}, g);
  }
  expect(grantXp).toHaveBeenCalledWith('g', 'u', 42, 'giveaway:xp:u');
  expect(grantBalance).toHaveBeenCalledWith(expect.objectContaining({ type: 'orbs', resourceId: 'gold', operationId: 'giveaway:orbs:u' }));
  expect(grantBalance).toHaveBeenCalledWith(expect.objectContaining({ type: 'fragments' }));
  expect(update).toHaveBeenCalled();
});
test('falha de DM não impede registro manual e registro falho permanece pendente', async () => {
  const update = jest.spyOn(Giveaway, 'updateOne').mockResolvedValue({});
  const send = jest.fn().mockResolvedValue({});
  const client = { users: { fetch: async () => ({ send: async () => { throw new Error('DM fechada'); } }) },
    channels: { fetch: async () => ({ isTextBased: () => true, send }) } };
  const g = { _id: 'g1', title: 'diário', reward: { name: 'Raça', quantity: 1, delivery: 'manual', logChannelId: 'log' },
    deliveries: [{ userId: 'u', state: 'pending' }] };
  await service.deliverRewards(client, g);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('<@u> ganhou') }));
  expect(update).toHaveBeenCalledWith(expect.anything(), { $set: { 'deliveries.$.state': 'delivered' } });
  update.mockClear();
  send.mockRejectedValue(new Error('canal indisponível'));
  await service.deliverRewards(client, g);
  expect(update).not.toHaveBeenCalledWith(expect.anything(), { $set: { 'deliveries.$.state': 'delivered' } });
});
test('encerramento legado sem participantes persiste resultado vazio', async () => {
  const lean = jest.fn().mockResolvedValue({ status: 'ended', winners: [] });
  const save = jest.spyOn(Giveaway, 'findOneAndUpdate').mockReturnValue({ lean });
  await service.closeGiveaway({}, { _id: 'x', status: 'ending', entrants: [], winnerCount: 1 });
  expect(save).toHaveBeenCalledWith({ _id: 'x', status: 'ending' }, expect.objectContaining({ $set: expect.objectContaining({ status: 'ended', winners: [], deliveries: [] }) }), expect.anything());
});

test('revalida cargos no encerramento e exclui quem perdeu o requisito', async () => {
  const save = jest.spyOn(Giveaway, 'findOneAndUpdate').mockReturnValue({ lean: async () => ({}) });
  const client = { guilds: { fetch: async () => ({ members: { fetch: async ({ user }) => ({
    roles: { cache: new Map((user === 'a' ? ['required'] : []).map((id) => [id, {}])) },
  }) } }) } };
  await service.closeGiveaway(client, { _id: 'g', guildId: 'guild', status: 'ending', winnerCount: 2,
    entrants: ['a', 'b'], entryWeights: { a: 3, b: 10 }, eligibility: { requiredRoleIds: ['required'] },
    reward: { type: 'xp' } });
  expect(save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ $set: expect.objectContaining({
    winners: ['a'], deliveries: [{ userId: 'a', state: 'pending', dmSent: false, logSent: false }],
  }) }), expect.anything());
});

test('XP concedido uma vez mesmo após falha na auditoria, sem multiplicador', async () => {
  const { UserXp, AdminAudit } = require('../src/database');
  const profile = { _id: 'profile', level: 0, xp: 90, xpCurveVersion: 2, rewardKeys: [] };
  jest.spyOn(UserXp, 'findOne').mockImplementation(async () => ({ ...profile, rewardKeys: [...profile.rewardKeys] }));
  const mutate = jest.spyOn(UserXp, 'findOneAndUpdate').mockImplementation(async (_filter, update) => {
    Object.assign(profile, update.$set);
    profile.rewardKeys.push(update.$addToSet.rewardKeys);
    return { ...profile };
  });
  jest.spyOn(AdminAudit, 'updateOne').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
  await expect(xp.grantGiveawayXp('g', 'u', 20, 'reward')).rejects.toThrow('offline');
  await xp.grantGiveawayXp('g', 'u', 20, 'reward');
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(profile).toMatchObject({ level: 1, xp: 10, rewardKeys: ['reward'] });
});

test.each(['fragments', 'orbs'])('saldo %s permanece idempotente após falha no histórico', async (type) => {
  const { EconomyAccount, EconomyOperation, EconomySettings, EconomyTransaction } = require('../src/database');
  let operation;
  let balance = 0;
  const keys = new Set();
  jest.spyOn(EconomySettings, 'findById').mockResolvedValue({ economy: {} });
  jest.spyOn(EconomyOperation, 'findById').mockImplementation(async () => operation);
  jest.spyOn(EconomyOperation, 'create').mockImplementation(async (doc) => { operation = doc; return doc; });
  jest.spyOn(EconomyOperation, 'updateOne').mockImplementation(async (_filter, update) => {
    Object.assign(operation, update.$set); return {};
  });
  jest.spyOn(EconomyAccount, 'findOneAndUpdate').mockImplementation(async (filter, update) => {
    if (update.$setOnInsert) return {};
    const key = update.$addToSet.recentOperationKeys;
    if (keys.has(key)) return null;
    keys.add(key);
    balance += Object.values(update.$inc)[0];
    return { wallet: balance };
  });
  jest.spyOn(EconomyAccount, 'findOne').mockImplementation(async () => ({ wallet: balance }));
  jest.spyOn(EconomyTransaction, 'updateOne').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
  const request = { guildId: 'g', userId: 'u', type, resourceId: type === 'orbs' ? 'gold' : '', amount: 12, operationId: 'reward' };
  await expect(economy.grantGiveawayBalance(request)).rejects.toThrow('offline');
  await economy.grantGiveawayBalance(request);
  await economy.grantGiveawayBalance(request);
  expect(balance).toBe(12);
  expect(keys.size).toBe(1);
});
