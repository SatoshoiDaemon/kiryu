const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PermissionFlagsBits } = require('discord.js');
const { LocalArchiveStore } = require('../src/modules/historicalArchiveStore');
const { HistoricalAcquisitionCollector } = require('../src/modules/historicalAcquisition');

const GUILD_ID = '100000000000000001';

function fakeInvite(code, overrides = {}) {
  return {
    code,
    guildId: GUILD_ID,
    inviter: { id: '200000000000000002', username: 'inviter' },
    channel: { id: '300000000000000003', name: 'welcome' },
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    expiresAt: null,
    maxUses: 0,
    maxAge: 0,
    uses: 0,
    temporary: false,
    ...overrides,
  };
}

function baseMember(id, joinedAt) {
  const joined = new Date(joinedAt);
  return {
    id,
    guild: { id: GUILD_ID },
    user: { id, username: 'member-' + id, globalName: null, bot: false, createdAt: new Date('2024-01-01T00:00:00Z') },
    joinedAt: joined,
    nickname: null,
    pending: false,
    roles: { cache: new Map() },
  };
}

function memberRow(member, observedAt) {
  return {
    timestamp_utc: observedAt,
    member_id: String(member.user.id),
    member_name: member.user.username,
    member_global_name: null,
    nickname: null,
    account_created_at_utc: member.user.createdAt.toISOString(),
    is_bot: false,
    joined_at_utc: member.joinedAt.toISOString(),
    role_ids_json: [],
    pending: false,
  };
}

function messageRow(id, at, channelId = '300000000000000003') {
  return {
    timestamp_utc: at,
    message_id: String(id),
    author_id: '400000000000000004',
    author_name: 'member-400000000000000004',
    channel_id: channelId,
    channel_name: 'general',
    category_id: '500000000000000005',
    category_name: 'community',
  };
}

async function makeFixture({ invites = [], permissions = ['Administrator'], features = [], vanity = null, start = '2026-12-10T12:00:00.000Z', debounce = 60_000 } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kiryu-acquisition-'));
  const store = new LocalArchiveStore({ rootDir });
  let now = new Date(start).getTime();
  const inviteMap = new Map(invites.map((invite) => [invite.code, invite]));
  const granted = new Set(permissions);
  let currentVanity = vanity;
  const permissionsMock = {
    has(flag) {
      if (granted.has('Administrator')) return true;
      if (flag === PermissionFlagsBits.ManageGuild) return granted.has('ManageGuild');
      if (flag === PermissionFlagsBits.ManageChannels) return granted.has('ManageChannels');
      if (flag === PermissionFlagsBits.ViewAuditLog) return granted.has('ViewAuditLog');
      if (flag === PermissionFlagsBits.Administrator) return false;
      return false;
    },
  };
  const guild = {
    id: GUILD_ID,
    name: 'Test server',
    features: [...features],
    vanityURLCode: vanity?.code || null,
    channels: { cache: new Map() },
    members: { me: { permissions: permissionsMock } },
    invites: { fetch: jest.fn(async () => new Map(inviteMap)) },
    fetchVanityData: jest.fn(async () => currentVanity),
  };
  const client = { guilds: { cache: new Map([[GUILD_ID, guild]]) } };
  const collector = new HistoricalAcquisitionCollector({
    store,
    client,
    guildId: GUILD_ID,
    now: () => now,
    logger: { warn: jest.fn(), error: jest.fn() },
    snapshotIntervalMs: 60_000,
    joinDebounceMs: debounce,
    minimumInviteReadIntervalMs: 0,
  });
  const setNow = (value) => { now = new Date(value).getTime(); };
  const advance = (milliseconds) => { now += milliseconds; };
  const addJoin = async (id, joinedAt = new Date(now).toISOString()) => {
    const member = baseMember(String(id), joinedAt);
    const observedAt = new Date(now).toISOString();
    const joinId = await collector.recordMemberJoin(member, memberRow(member, observedAt), observedAt);
    return { member, joinId };
  };
  const rows = async (dataset, at = new Date(now).toISOString()) => {
    const filePath = store.partitionPath(GUILD_ID, at, dataset).filePath;
    const content = await fs.readFile(filePath, 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error));
    return content.split('\n').filter(Boolean).map((line) => JSON.parse(line).row);
  };
  const cleanup = async () => {
    if (collector.joinTimer) clearTimeout(collector.joinTimer);
    await fs.rm(rootDir, { recursive: true, force: true });
  };
  return { rootDir, store, guild, client, collector, inviteMap, permissionsMock, setNow, advance, addJoin, rows, cleanup, isoNow: () => new Date(now).toISOString(), setVanity(value) { currentVanity = value; guild.vanityURLCode = value?.code || null; } };
}

describe('coleta histórica de convites e ativação', () => {
  let fixtures = [];
  async function fixture(options) {
    const current = await makeFixture(options);
    fixtures.push(current);
    return current;
  }
  afterEach(async () => {
    await Promise.all(fixtures.map((item) => item.cleanup()));
    fixtures = [];
  });

  test('atribui a entrada ao convite cuja contagem aumentou e preserva criador e canal', async () => {
    const invite = fakeInvite('abc123', { uses: 0 });
    const f = await fixture({ invites: [invite] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('abc123', fakeInvite('abc123', { uses: 1 }));
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();

    const [join] = await f.rows('joins');
    expect(join).toMatchObject({
      invite_code: 'abc123', invite_creator_id: '200000000000000002', invite_creator_name: 'inviter',
      invite_channel_id: '300000000000000003', invite_channel_name: 'welcome',
      source_type: 'regular_invite', attribution_method: 'invite_use_delta',
      attribution_certainty: 'inferred_unambiguous',
    });
    expect(join.join_id).toMatch(/^join_[a-f0-9]{32}$/);
    expect((await f.rows('invites')).some((row) => row.event_type === 'uses_changed' && row.uses_before === 0 && row.uses_after === 1)).toBe(true);
  });

  test('atribui vários membros ao mesmo convite quando a diferença dos usos coincide com as entradas', async () => {
    const f = await fixture({ invites: [fakeInvite('group', { uses: 0 })] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('group', fakeInvite('group', { uses: 2 }));
    await f.addJoin('400000000000000004');
    f.advance(50);
    await f.addJoin('400000000000000006');
    await f.collector.flushPendingJoins();

    expect((await f.rows('joins')).map((row) => [row.invite_code, row.attribution_certainty])).toEqual([
      ['group', 'inferred_unambiguous'], ['group', 'inferred_unambiguous'],
    ]);
  });

  test('inclui entradas simultâneas que chegam enquanto a leitura de contadores está em andamento', async () => {
    const f = await fixture({ invites: [fakeInvite('during-fetch', { uses: 0 })] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('during-fetch', fakeInvite('during-fetch', { uses: 2 }));
    await f.addJoin('400000000000000004');
    let secondJoinPromise;
    f.guild.invites.fetch.mockImplementationOnce(async () => {
      secondJoinPromise = f.addJoin('400000000000000006');
      return new Map(f.inviteMap);
    });
    await f.collector.flushPendingJoins();
    await secondJoinPromise;
    expect((await f.rows('joins')).map((row) => [row.invite_code, row.attribution_certainty])).toEqual([
      ['during-fetch', 'inferred_unambiguous'], ['during-fetch', 'inferred_unambiguous'],
    ]);
  });

  test('marca atribuição como ambígua quando múltiplos convites tiveram aumento simultâneo', async () => {
    const f = await fixture({ invites: [fakeInvite('first'), fakeInvite('second', { inviter: { id: '200000000000000007', username: 'other' } })] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('first', fakeInvite('first', { uses: 1 }));
    f.inviteMap.set('second', fakeInvite('second', { uses: 1, inviter: { id: '200000000000000007', username: 'other' } }));
    await f.addJoin('400000000000000004');
    f.advance(50);
    await f.addJoin('400000000000000006');
    await f.collector.flushPendingJoins();

    expect((await f.rows('joins')).map((row) => row.attribution_certainty)).toEqual(['ambiguous', 'ambiguous']);
    expect((await f.rows('joins'))[0].attribution_evidence_json.candidate_codes).toHaveLength(2);
  });

  test('marca lote com diferença incompatível como ambíguo e deixa origem sem alteração como desconhecida', async () => {
    const f = await fixture({ invites: [fakeInvite('only')] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('only', fakeInvite('only', { uses: 1 }));
    await f.addJoin('400000000000000004');
    f.advance(10);
    await f.addJoin('400000000000000006');
    await f.collector.flushPendingJoins();
    expect((await f.rows('joins')).map((row) => row.attribution_certainty)).toEqual(['ambiguous', 'ambiguous']);

    f.advance(1000);
    await f.addJoin('400000000000000008');
    await f.collector.flushPendingJoins();
    expect((await f.rows('joins')).map((row) => row.attribution_certainty)).toEqual(['ambiguous', 'ambiguous', 'unknown']);
  });

  test('atribui convite de utilização única desaparecido usando sua última utilização e o evento de exclusão', async () => {
    const invite = fakeInvite('once', { maxUses: 1, uses: 0 });
    const f = await fixture({ invites: [invite] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.delete('once');
    await f.collector.recordInviteDelete(fakeInvite('once', { maxUses: 1, uses: 1 }));
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join).toMatchObject({ invite_code: 'once', attribution_certainty: 'inferred_unambiguous', attribution_method: 'deleted_invite_use_delta' });
  });

  test('atribui convite de utilização única quando o evento de exclusão não fornece usos', async () => {
    const f = await fixture({ invites: [fakeInvite('once', { maxUses: 1, uses: 0 })] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.delete('once');
    await f.collector.recordInviteDelete({ code: 'once', guildId: GUILD_ID });
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join).toMatchObject({ invite_code: 'once', attribution_certainty: 'inferred_unambiguous', attribution_method: 'single_remaining_use_disappearance' });
    expect((await f.rows('invites')).find((row) => row.event_type === 'deleted').uses_after).toBeNull();
  });

  test('usa o único convite com uma utilização restante quando a exclusão não informa o contador final', async () => {
    const f = await fixture({ invites: [fakeInvite('once', { maxUses: 1, uses: 0 })] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.delete('once');
    await f.collector.recordInviteDelete({ code: 'once', guildId: GUILD_ID });
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join).toMatchObject({ invite_code: 'once', attribution_certainty: 'inferred_unambiguous', attribution_method: 'single_remaining_use_disappearance' });
    const deletion = (await f.rows('invites')).find((row) => row.event_type === 'deleted');
    expect(deletion.uses_after).toBeNull();
  });

  test('atribui entradas pela diferença do contador de vanity URL', async () => {
    const f = await fixture({ features: ['VANITY_URL'], vanity: { code: 'eternity', uses: 4 } });
    await f.collector.begin();
    f.advance(1000);
    f.setVanity({ code: 'eternity', uses: 5 });
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join).toMatchObject({ invite_code: 'eternity', source_type: 'vanity', attribution_method: 'vanity_use_delta', attribution_certainty: 'inferred_unambiguous' });
    expect(join.invite_creator_id).toBeNull();
  });

  test('não atribui convite expirado que desapareceu antes da entrada', async () => {
    const invite = fakeInvite('expired', { maxUses: 1, uses: 0, expiresAt: new Date('2026-12-10T12:00:00.500Z') });
    const f = await fixture({ invites: [invite] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.delete('expired');
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join.attribution_certainty).toBe('unknown');
    expect(join.invite_code).toBeNull();
    expect((await f.rows('invites')).some((row) => row.event_type === 'missing_from_snapshot')).toBe(true);
  });

  test('registra snapshots, descobertas, criação, exclusão e mudanças observáveis sem inventar exclusão', async () => {
    const f = await fixture({ invites: [fakeInvite('initial')] });
    await f.collector.begin();
    f.advance(1000);
    await f.collector.recordInviteCreate(fakeInvite('new-code'));
    f.inviteMap.set('new-code', fakeInvite('new-code'));
    await f.collector.reconcileInvites({ reason: 'test_reconciliation' });
    f.advance(1000);
    await f.collector.recordInviteDelete(fakeInvite('new-code'));
    const events = (await f.rows('invites')).map((row) => row.event_type);
    expect(events).toContain('discovered_at_startup');
    expect(events).toContain('created');
    expect(events).toContain('snapshot');
    expect(events).toContain('deleted');
    expect(events).not.toContain('deleted_from_snapshot');
  });

  test('permite comparação pela lista com VIEW_AUDIT_LOG e registra à parte a falta de metadados do criador', async () => {
    const f = await fixture({ invites: [fakeInvite('visible', { inviter: null })], permissions: ['ViewAuditLog'] });
    await f.collector.begin();
    expect(f.guild.invites.fetch).toHaveBeenCalledTimes(1);
    expect((await f.rows('invites')).some((row) => row.event_type === 'observation_failed')).toBe(true);
    f.advance(1000);
    f.inviteMap.set('visible', fakeInvite('visible', { uses: 1, inviter: null }));
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join).toMatchObject({ invite_code: 'visible', attribution_certainty: 'inferred_unambiguous' });
    expect(join.invite_creator_id).toBeNull();
    expect((await f.rows('uptime')).some((row) => row.event === 'invite_access_failure')).toBe(true);
    expect((await f.rows('invites')).some((row) => row.evidence_json?.endpoint === 'invite_gateway_events')).toBe(true);
  });

  test('registra ausência de permissão sem chamar a API nem interromper o registro de entrada e saída', async () => {
    const f = await fixture({ permissions: [] });
    await f.collector.begin();
    expect(f.guild.invites.fetch).not.toHaveBeenCalled();
    f.advance(1000);
    const { member } = await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    f.advance(1000);
    await f.collector.recordMemberLeave(member, memberRow(member, f.isoNow()), f.isoNow());
    const [join] = await f.rows('joins');
    const [leave] = await f.rows('leaves');
    expect(join.attribution_certainty).toBe('not_evaluated');
    expect(leave.join_id).toBe(join.join_id);
    expect((await f.rows('invites')).some((row) => row.evidence_json?.reason === 'permission_missing')).toBe(true);
  });

  test('registra resposta HTTP 403 como falha real de acesso e preserva a entrada', async () => {
    const f = await fixture({ invites: [fakeInvite('restricted')] });
    await f.collector.begin();
    f.guild.invites.fetch.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403, code: 'HTTP_403' }));
    f.advance(1000);
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const [join] = await f.rows('joins');
    expect(join.attribution_certainty).toBe('not_evaluated');
    const failures = await f.rows('invites');
    expect(failures.some((row) => row.evidence_json?.reason === 'permission_denied' && row.evidence_json?.status === 403)).toBe(true);
  });

  test('associa cada saída à sua permanência e permite reentrada com novo join_id', async () => {
    const f = await fixture();
    await f.collector.begin();
    f.advance(1000);
    const first = await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    f.advance(1000);
    await f.collector.recordMemberLeave(first.member, memberRow(first.member, f.isoNow()), f.isoNow());
    f.advance(1000);
    const second = await f.addJoin('400000000000000004', f.isoNow());
    await f.collector.flushPendingJoins();
    const joins = await f.rows('joins');
    const leaves = await f.rows('leaves');
    expect(joins).toHaveLength(2);
    expect(joins[0].join_id).not.toBe(joins[1].join_id);
    expect(leaves[0].join_id).toBe(joins[0].join_id);
    expect(second.joinId).toBe(joins[1].join_id);
  });

  test('registra uma ativação por permanência, inclusive após saída e reentrada', async () => {
    const f = await fixture();
    await f.collector.begin();
    f.advance(1000);
    const first = await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const message = (id) => ({ id: String(id), author: { id: '400000000000000004', username: 'member', bot: false }, guildId: GUILD_ID, system: false });
    await Promise.all([
      f.collector.recordFirstMessage(message('msg-1'), messageRow('msg-1', f.isoNow())),
      f.collector.recordFirstMessage(message('msg-2'), messageRow('msg-2', f.isoNow())),
    ]);
    f.advance(1000);
    await f.collector.recordMemberLeave(first.member, memberRow(first.member, f.isoNow()), f.isoNow());
    f.advance(1000);
    const second = await f.addJoin('400000000000000004', '2026-12-10T12:00:03.000Z');
    await f.collector.flushPendingJoins();
    await f.collector.recordFirstMessage(message('msg-3'), messageRow('msg-3', '2026-12-10T12:00:04.000Z'));
    const activations = (await f.rows('activation')).filter((row) => row.activation_status === 'activated');
    expect(activations).toHaveLength(2);
    expect(activations.map((row) => row.join_id)).toEqual([first.joinId, second.joinId]);
    expect(activations.every((row) => !Object.hasOwn(row, 'content'))).toBe(true);
    expect(f.guild.invites.fetch).toHaveBeenCalledTimes(3);
  });

  test('marca primeira mensagem anterior à entrada observada como tenure desconhecida, sem classificar ativação', async () => {
    const f = await fixture();
    await f.collector.begin();
    const message = { id: 'old-message', author: { id: '400000000000000004', username: 'member', bot: false }, guildId: GUILD_ID };
    await f.collector.recordFirstMessage(message, messageRow('old-message', '2026-12-10T12:00:00.000Z'));
    await f.collector.recordFirstMessage({ ...message, id: 'later-message' }, messageRow('later-message', '2026-12-10T12:00:01.000Z'));
    const rows = await f.rows('activation');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ activation_status: 'unknown_tenure', join_id: null, observation_status: 'unknown_tenure' });
  });

  test('não classifica mensagem de sistema ou webhook como ativação e mantém esses metadados', async () => {
    const f = await fixture();
    await f.collector.begin();
    f.advance(1000);
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    const makeMessage = (id, extra = {}) => ({ id, author: { id: '400000000000000004', username: 'member', bot: false }, guildId: GUILD_ID, ...extra });
    await f.collector.recordFirstMessage(makeMessage('system', { system: true }), messageRow('system', '2026-12-10T12:00:01.000Z'));
    await f.collector.recordFirstMessage(makeMessage('hook', { webhookId: '600000000000000006' }), messageRow('hook', '2026-12-10T12:00:02.000Z'));
    await f.collector.recordFirstMessage(makeMessage('normal'), messageRow('normal', '2026-12-10T12:00:03.000Z'));
    const rows = await f.rows('activation');
    expect(rows.map((row) => row.activation_status)).toEqual(['excluded_system_message', 'excluded_webhook_message', 'activated']);
    expect(rows[0].is_system_message).toBe(true);
    expect(rows[1]).toMatchObject({ is_webhook: true, webhook_id: '600000000000000006' });
  });

  test('lacuna do Gateway bloqueia atribuição cruzada e preserva a mensagem sem falsa ativação', async () => {
    const f = await fixture({ invites: [fakeInvite('known')] });
    await f.collector.begin();
    f.advance(1000);
    const { joinId } = await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();
    await f.collector.markObservationGap('gateway_disconnected', { shard_id: 0 });
    await f.collector.recordFirstMessage({ id: 'gap-message', author: { id: '400000000000000004', username: 'member', bot: false } }, messageRow('gap-message', '2026-12-10T12:00:03.000Z'));
    const [activation] = await f.rows('activation');
    expect(activation).toMatchObject({ activation_status: 'unknown_after_observation_gap', join_id: null, candidate_join_id: joinId });
    expect((await f.rows('uptime')).some((row) => row.event === 'acquisition_observation_gap')).toBe(true);
  });

  test('não atribui entrada reproduzida após reconexão quando o timestamp do membro cai dentro da lacuna', async () => {
    const f = await fixture({ invites: [fakeInvite('replayed')] });
    await f.collector.begin();
    f.advance(1000);
    await f.collector.markObservationGap('gateway_disconnected', { shard_id: 0 });
    f.advance(5000);
    await f.collector.reconnectAfterGap('gateway_resume_baseline');

    f.advance(1000);
    f.inviteMap.set('replayed', fakeInvite('replayed', { uses: 1 }));
    await f.addJoin('400000000000000004', '2026-12-10T12:00:03.000Z');
    await f.collector.flushPendingJoins();

    const [join] = await f.rows('joins');
    expect(join).toMatchObject({
      attribution_certainty: 'not_evaluated',
      attribution_method: 'member_join_occurred_during_observation_gap',
      observation_status: 'gateway_observation_gap',
    });
    expect(join.invite_code).toBeNull();
  });

  test('atribui as entradas contínuas de um lote sem misturá-las com uma entrada reproduzida durante a lacuna', async () => {
    const f = await fixture({ invites: [fakeInvite('post-gap')] });
    await f.collector.begin();
    f.advance(1000);
    await f.collector.markObservationGap('gateway_disconnected', { shard_id: 0 });
    f.advance(5000);
    await f.collector.reconnectAfterGap('gateway_resume_baseline');

    f.advance(1000);
    f.inviteMap.set('post-gap', fakeInvite('post-gap', { uses: 1 }));
    await f.addJoin('400000000000000004', '2026-12-10T12:00:03.000Z');
    await f.addJoin('400000000000000006', f.isoNow());
    await f.collector.flushPendingJoins();

    const joins = await f.rows('joins');
    expect(joins[0]).toMatchObject({ attribution_certainty: 'not_evaluated', attribution_method: 'member_join_occurred_during_observation_gap' });
    expect(joins[1]).toMatchObject({ invite_code: 'post-gap', attribution_certainty: 'inferred_unambiguous' });
  });

  test('ignora mensagens com timestamp anterior à entrada ao escolher a primeira mensagem da permanência', async () => {
    const f = await fixture();
    await f.collector.begin();
    f.advance(1000);
    await f.addJoin('400000000000000004');
    await f.collector.flushPendingJoins();

    const message = (id) => ({ id, author: { id: '400000000000000004', username: 'member', bot: false }, guildId: GUILD_ID });
    await f.collector.recordFirstMessage(message('stale'), messageRow('stale', '2026-12-10T12:00:00.500Z'));
    await f.collector.recordFirstMessage(message('first-after-join'), messageRow('first-after-join', '2026-12-10T12:00:02.000Z'));

    const [activation] = (await f.rows('activation')).filter((row) => row.activation_status === 'activated');
    expect(activation.message_id).toBe('first-after-join');
  });

  test('recupera entrada interrompida antes da comparação como não avaliada após reinicialização', async () => {
    const f = await fixture();
    await f.collector.begin();
    f.advance(1000);
    await f.addJoin('400000000000000004');
    const restarted = new HistoricalAcquisitionCollector({
      store: new LocalArchiveStore({ rootDir: f.rootDir }), client: f.client, guildId: GUILD_ID,
      now: () => Date.parse('2026-12-10T12:00:02.000Z'), logger: { warn: jest.fn() }, minimumInviteReadIntervalMs: 0,
    });
    await restarted.begin();
    const rows = await f.rows('joins', '2026-12-10T12:00:01.000Z');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attribution_certainty: 'not_evaluated', attribution_method: 'pending_join_recovered_after_restart', observation_status: 'gap_after_process_restart' });
    if (restarted.joinTimer) clearTimeout(restarted.joinTimer);
  });

  test('reconcilia contadores após reinicialização sem usar diferenças acumuladas para atribuição', async () => {
    const invite = fakeInvite('offline', { uses: 0 });
    const f = await fixture({ invites: [invite] });
    await f.collector.begin();
    f.advance(1000);
    f.inviteMap.set('offline', fakeInvite('offline', { uses: 3 }));
    const restarted = new HistoricalAcquisitionCollector({ store: new LocalArchiveStore({ rootDir: f.rootDir }), client: f.client, guildId: GUILD_ID, now: () => Date.parse('2026-12-10T12:00:02.000Z'), logger: { warn: jest.fn() }, minimumInviteReadIntervalMs: 0 });
    await restarted.begin();
    const inviteRows = await f.rows('invites');
    expect(inviteRows.some((row) => row.event_type === 'uses_changed_during_gap' && row.uses_before === 0 && row.uses_after === 3)).toBe(true);
    const { member } = await fixtureJoinOn(restarted, '400000000000000004', '2026-12-10T12:00:02.000Z');
    await restarted.flushPendingJoins();
    const joins = await f.rows('joins', '2026-12-10T12:00:02.000Z');
    expect(joins[0].attribution_certainty).toBe('unknown');
    if (restarted.joinTimer) clearTimeout(restarted.joinTimer);
    expect(member.user.id).toBe('400000000000000004');
  });

  test('journal recupera registros e estado se o processo parar durante commit', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kiryu-acquisition-journal-'));
    try {
      const first = new LocalArchiveStore({ rootDir });
      const originalAppend = first.append.bind(first);
      first.append = jest.fn().mockRejectedValueOnce(new Error('disk interrupted')).mockImplementation(originalAppend);
      const operational = { inviteBaselineValid: true, invites: {}, vanity: null, deletedInviteCandidates: [], memberStays: { member: { join_id: 'j1' } }, pendingJoins: {} };
      await expect(first.commitOperationalRecords(GUILD_ID, [{ dataset: 'uptime', dedupeKey: 'op-1', row: { timestamp_utc: '2026-12-10T12:00:00.000Z', event: 'recover_me' } }], operational)).rejects.toThrow('disk interrupted');
      const restarted = new LocalArchiveStore({ rootDir });
      await expect(restarted.recoverPendingOperations()).resolves.toBe(1);
      expect(await restarted.getOperationalState(GUILD_ID)).toMatchObject(operational);
      const partition = restarted.partitionPath(GUILD_ID, '2026-12-10T12:00:00.000Z', 'uptime');
      const entries = (await fs.readFile(partition.filePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      expect(entries.map((entry) => entry.row.event)).toEqual(['recover_me']);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('mantém compatibilidade com estado v1 e acrescenta colunas sem descartar CSV legado', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kiryu-acquisition-v1-'));
    try {
      await fs.mkdir(rootDir, { recursive: true });
      await fs.writeFile(path.join(rootDir, 'sync-state.json'), JSON.stringify({ version: 1, remoteObjects: {}, runtime: { cleanShutdown: true } }));
      const store = new LocalArchiveStore({ rootDir });
      await store.append(GUILD_ID, 'joins', { timestamp_utc: '2026-12-10T12:00:00.000Z', member_id: '400000000000000004', member_name: 'legacy' }, 'legacy-join');
      const partition = (await store.listDirtyPartitions())[0];
      const snapshot = await store.createCsvSnapshot(partition, { minimumBytes: 512 });
      const csv = await fs.readFile(snapshot.path, 'utf8');
      expect(csv.split('\r\n')[0]).toContain('join_id');
      expect(csv).toContain('legacy');
      expect(csv).toContain('file_metadata');
      expect(await store.getOperationalState(GUILD_ID)).toMatchObject({ inviteBaselineValid: false, invites: {} });
      await fs.rm(snapshot.path, { force: true });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('particiona eventos de entrada em dias UTC distintos, inclusive na virada de ano', async () => {
    const f = await fixture({ start: '2026-12-31T23:59:59.000Z', invites: [fakeInvite('utc')] });
    await f.collector.begin();
    const firstAt = '2026-12-31T23:59:59.500Z';
    const first = baseMember('400000000000000004', firstAt);
    await f.collector.recordMemberJoin(first, memberRow(first, firstAt), firstAt);
    await f.collector.flushPendingJoins();
    const secondAt = '2027-01-01T00:00:00.000Z';
    f.setNow(secondAt);
    const second = baseMember('400000000000000006', secondAt);
    await f.collector.recordMemberJoin(second, memberRow(second, secondAt), secondAt);
    await f.collector.flushPendingJoins();
    await expect(fs.stat(f.store.partitionPath(GUILD_ID, firstAt, 'joins').filePath)).resolves.toBeDefined();
    await expect(fs.stat(f.store.partitionPath(GUILD_ID, secondAt, 'joins').filePath)).resolves.toBeDefined();
  });
});

async function fixtureJoinOn(collector, id, at) {
  const member = baseMember(String(id), at);
  await collector.recordMemberJoin(member, memberRow(member, at), at);
  return { member };
}
