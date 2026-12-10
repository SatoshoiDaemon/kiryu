const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SCHEMAS, serializeCsv, getUtcDateParts, LocalArchiveStore } = require('../src/modules/historicalArchiveStore');
const { HistoricalArchiveSync } = require('../src/modules/historicalArchiveSync');
const { HistoricalArchiveCollector, createMessageRecord, createServerRecord } = require('../src/modules/historicalArchive');

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'kiryu-historical-'));
}

function messageRow(timestamp, id, overrides = {}) {
  return {
    timestamp_utc: timestamp,
    message_id: String(id),
    author_id: '000000000000000001',
    author_name: 'member',
    author_global_name: null,
    channel_id: '000000000000000010',
    channel_name: 'general',
    category_id: null,
    category_name: null,
    author_is_bot: false,
    reply_to_message_id: null,
    attachment_count: 0,
    ...overrides,
  };
}

function blobClient({ ids = ['upload-1'], updatedIds = ['permanent-1'], deleteObject } = {}) {
  let uploadIndex = 0;
  let updateIndex = 0;
  return {
    put: jest.fn(async () => ({ id: ids[Math.min(uploadIndex++, ids.length - 1)], private: true, url: null })),
    update: jest.fn(async () => [{ ok: true, id: updatedIds[Math.min(updateIndex++, updatedIds.length - 1)], private: true, url: null, expires_at: null }]),
    delete: jest.fn(async (...args) => deleteObject ? deleteObject(...args) : undefined),
    info: jest.fn(async (id) => ({ id, private: true, url: null, expires_at: null, original_name: 'messages.csv' })),
    rules: { get: jest.fn().mockResolvedValue([]) },
    list: jest.fn(async function* listObjects() {}),
  };
}

function memoryArchiveStore(writes = []) {
  const states = new Map();
  return {
    append: jest.fn(async (guildId, dataset, row, dedupeKey) => { writes.push([guildId, dataset, row, dedupeKey]); return true; }),
    getOperationalState: jest.fn(async (guildId) => structuredClone(states.get(String(guildId)) || {})),
    setOperationalState: jest.fn(async (guildId, state) => { states.set(String(guildId), structuredClone(state)); }),
    commitOperationalRecords: jest.fn(async (guildId, records, state) => {
      for (const record of records) writes.push([String(guildId), record.dataset, record.row, record.dedupeKey]);
      states.set(String(guildId), structuredClone(state));
      return records.length;
    }),
    recoverPendingOperations: jest.fn(async () => 0),
  };
}

describe('arquivo histórico do Discord', () => {
  test('serializa CSV com IDs textuais, aspas, vírgulas e campos multilinha', () => {
    const csv = serializeCsv('announcements', [{
      server_id: '000123456789012345',
      timestamp_utc: '2026-12-31T23:59:59.000Z',
      message_id: '000987654321098765',
      content: 'Aviso, "importante"\r\nlinha dois',
      attachments_json: [{ filename: 'arquivo,final.pdf' }],
    }]);

    expect(csv).toContain('"Aviso, ""importante""\r\nlinha dois"');
    expect(csv).toContain('"[{""filename"":""arquivo,final.pdf""}]"');
    expect(csv).toContain('000123456789012345');
    expect(SCHEMAS.messages).not.toContain('content');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  test('deduplica por partição antes e depois de reiniciar, sem perder o registro confirmado em disco', async () => {
    const rootDir = await makeTempDir();
    try {
      const timestamp = '2026-12-31T23:59:59.999Z';
      const first = new LocalArchiveStore({ rootDir });
      expect(await first.append('000123', 'messages', messageRow(timestamp, '000456'), 'message:000456')).toBe(true);
      expect(await first.append('000123', 'messages', messageRow(timestamp, '000456'), 'message:000456')).toBe(false);

      const restarted = new LocalArchiveStore({ rootDir });
      expect(await restarted.append('000123', 'messages', messageRow(timestamp, '000456'), 'message:000456')).toBe(false);
      const partitions = await restarted.listDirtyPartitions();
      expect(partitions).toHaveLength(1);
      expect(partitions[0].objectKey).toBe('000123/2026/12/31/messages');
      expect(partitions[0].filePath).toContain(path.join('2026', '12', '31', 'messages.jsonl'));

      const snapshot = await restarted.createCsvSnapshot(partitions[0]);
      expect(snapshot.byteLength).toBeGreaterThan(0);
      expect(await fs.readFile(snapshot.path, 'utf8')).toContain('000456');
      await fs.rm(snapshot.path, { force: true });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('separa automaticamente anos, meses e dias pela data UTC do evento', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      expect(getUtcDateParts('2026-12-31T23:59:59.999Z')).toEqual({ year: '2026', month: '12', day: '31' });
      await store.append('123', 'messages', messageRow('2026-12-31T23:59:59.999Z', '1'), 'message:1');
      await store.append('123', 'messages', messageRow('2027-01-01T00:00:00.000Z', '2'), 'message:2');
      expect((await store.listDirtyPartitions()).map((partition) => partition.objectKey)).toEqual([
        '123/2026/12/31/messages',
        '123/2027/01/01/messages',
      ]);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('remove do disco um dia antigo somente depois de confirmar seu objeto remoto', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const oldTimestamp = '2026-12-30T23:59:00.000Z';
      const currentTimestamp = '2026-12-31T00:01:00.000Z';
      await store.append('123', 'messages', messageRow(oldTimestamp, '1'), 'message:1');
      await store.append('123', 'messages', messageRow(currentTimestamp, '2'), 'message:2');
      const oldPartition = store.partitionPath('123', oldTimestamp, 'messages');
      const currentPartition = store.partitionPath('123', currentTimestamp, 'messages');
      const oldSize = (await fs.stat(oldPartition.filePath)).size;
      await store.markRemoteSnapshot(oldPartition.objectKey, { id: 'private-old', sha256: 'old', syncedOffset: oldSize });

      await expect(store.pruneSyncedBefore('2026-12-31')).resolves.toBe(1);
      await expect(fs.stat(oldPartition.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(currentPartition.filePath)).resolves.toBeDefined();

      await store.append('123', 'messages', messageRow(oldTimestamp, '3'), 'message:3');
      const latePartition = store.partitionPath('123', oldTimestamp, 'messages');
      const lateSize = (await fs.stat(latePartition.filePath)).size;
      await store.markRemoteSnapshot(oldPartition.objectKey, { id: 'private-newer', sha256: 'newer', syncedOffset: lateSize });
      const pending = await store.listPendingDeletions();
      expect(pending).toEqual([{ objectKey: oldPartition.objectKey, id: 'private-old' }]);
      await expect(store.pruneSyncedBefore('2026-12-31')).resolves.toBe(0);
      await expect(fs.stat(latePartition.filePath)).resolves.toBeDefined();
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('recupera uma última linha incompleta e mantém registros anteriores após reiniciar', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const timestamp = '2026-12-06T12:00:00.000Z';
      await store.append('123', 'messages', messageRow(timestamp, '1'), 'message:1');
      const filePath = store.partitionPath('123', timestamp, 'messages').filePath;
      await fs.appendFile(filePath, '{"key":"interrupted"');

      const recovered = new LocalArchiveStore({ rootDir });
      expect(await recovered.append('123', 'messages', messageRow(timestamp, '1'), 'message:1')).toBe(false);
      expect(await recovered.append('123', 'messages', messageRow(timestamp, '2'), 'message:2')).toBe(true);
      const [partition] = await recovered.listDirtyPartitions();
      const snapshot = await recovered.createCsvSnapshot(partition);
      const csv = await fs.readFile(snapshot.path, 'utf8');
      expect(csv.match(/2026-12-06T12:00:00\.000Z/g)).toHaveLength(2);
      await fs.rm(snapshot.path, { force: true });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('sincroniza somente CSV privado e permanente antes de substituir o ID remoto', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const blob = blobClient({ ids: ['upload-1', 'upload-2'], updatedIds: ['permanent-1', 'permanent-2'] });
      const sync = new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger: { warn: jest.fn(), error: jest.fn() } });
      const timestamp = '2026-12-06T12:00:00.000Z';
      await store.append('123', 'messages', messageRow(timestamp, '1', { channel_name: 'x'.repeat(600) }), 'message:1');

      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 1, pending: 0 });
      const options = blob.put.mock.calls[0][1];
      expect(options).toMatchObject({
        name: 'messages',
        filename: 'messages.csv',
        mime_type: 'text/csv',
        prefix: 'Kiryu/123/2026/12/06',
        private: true,
        security_hash: true,
      });
      expect(blob.update).toHaveBeenCalledWith('upload-1', { expire: null });
      expect(blob.delete).not.toHaveBeenCalled();
      expect(await store.getRemoteEntry('123/2026/12/06/messages')).toMatchObject({ id: 'permanent-1' });

      await store.append('123', 'messages', messageRow(timestamp, '2', { channel_name: 'y'.repeat(600) }), 'message:2');
      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 1, pending: 0 });
      expect(blob.delete).toHaveBeenCalledWith('permanent-1');
      expect(await store.getRemoteEntry('123/2026/12/06/messages')).toMatchObject({ id: 'permanent-2', pendingDeleteIds: [] });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('reconcilia e remove objetos privados órfãos de uma tentativa interrompida', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const blob = blobClient();
      blob.list.mockImplementation(async function* listObjects() {
        yield { id: 'permanent-1', private: true, url: null };
        yield { id: 'orphaned-upload', private: true, url: null };
        yield { id: 'other-dataset', private: true, url: null };
      });
      blob.info.mockImplementation(async (id) => ({
        id, private: true, url: null, expires_at: null,
        original_name: id === 'other-dataset' ? 'joins.csv' : 'messages.csv',
      }));
      const sync = new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger: { warn: jest.fn(), error: jest.fn() } });
      await store.append('123', 'messages', messageRow('2026-12-06T12:00:00.000Z', '1', { channel_name: 'x'.repeat(600) }), 'message:1');

      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 1, pending: 0 });
      expect(blob.list).toHaveBeenCalledWith({ prefix: 'Kiryu/123/2026/12/06/', private: true });
      expect(blob.delete).toHaveBeenCalledWith('orphaned-upload');
      expect(blob.delete).not.toHaveBeenCalledWith('other-dataset');
      expect(await store.getRemoteEntry('123/2026/12/06/messages')).toMatchObject({ reconciliationNeeded: false });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('mantém outbox local quando Blob falha e retoma upload no próximo intervalo', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const blob = blobClient();
      blob.put.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'STORAGE_UNAVAILABLE' }));
      const sync = new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger: { warn: jest.fn(), error: jest.fn() } });
      const timestamp = '2026-12-06T12:00:00.000Z';
      await store.append('123', 'messages', messageRow(timestamp, '1', { channel_name: 'x'.repeat(600) }), 'message:1');

      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 0, pending: 1 });
      expect((await store.listDirtyPartitions())).toHaveLength(1);
      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 1, pending: 0 });
      expect(await store.getRemoteEntry('123/2026/12/06/messages')).toMatchObject({ id: 'permanent-1' });
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('completa CSVs pequenos com uma linha tipada de metadados sem evento fictício', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const blob = blobClient();
      let uploadedCsv = '';
      blob.put.mockImplementation(async (snapshotPath) => {
        uploadedCsv = await fs.readFile(snapshotPath, 'utf8');
        return { id: 'upload-1', private: true, url: null };
      });
      const sync = new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger: { warn: jest.fn(), error: jest.fn() } });
      await store.append('123', 'joins', {
        timestamp_utc: '2026-12-06T12:00:00.000Z', member_id: '456', member_name: 'A', is_bot: false,
      }, 'join:1');

      await expect(sync.sync()).resolves.toMatchObject({ uploaded: 1, tooSmall: 0, pending: 0 });
      expect(blob.put).toHaveBeenCalledTimes(1);
      expect(Buffer.byteLength(uploadedCsv)).toBeGreaterThanOrEqual(512);
      expect(uploadedCsv).toContain('file_metadata');
      expect(uploadedCsv).toContain('square_cloud_blob_minimum_object_size');
      expect(uploadedCsv).not.toContain('fake_member');
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('recusa um prefixo com regra de exclusão automática para não perder histórico', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      const blob = blobClient();
      blob.rules.get.mockResolvedValue([{ prefix: 'Kiryu/', delete_after_days: 30 }]);
      const sync = new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger: { warn: jest.fn(), error: jest.fn() } });
      await store.append('123', 'messages', messageRow('2026-12-06T12:00:00.000Z', '1', { channel_name: 'x'.repeat(600) }), 'message:1');

      await expect(sync.sync()).rejects.toMatchObject({ code: 'ARCHIVE_RETENTION_RULE_CONFLICT' });
      expect(blob.put).not.toHaveBeenCalled();
      expect(await store.listDirtyPartitions()).toHaveLength(1);
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('retenta a remoção da versão anterior depois de reiniciar', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      let failDeletion = false;
      const blob = blobClient({
        ids: ['upload-1', 'upload-2'],
        updatedIds: ['permanent-1', 'permanent-2'],
        deleteObject: jest.fn(async () => {
          if (failDeletion) throw Object.assign(new Error('offline'), { code: 'STORAGE_UNAVAILABLE' });
        }),
      });
      const logger = { warn: jest.fn(), error: jest.fn() };
      const timestamp = '2026-12-06T12:00:00.000Z';
      await store.append('123', 'messages', messageRow(timestamp, '1', { channel_name: 'x'.repeat(600) }), 'message:1');
      await new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger }).sync();
      failDeletion = true;
      await store.append('123', 'messages', messageRow(timestamp, '2', { channel_name: 'y'.repeat(600) }), 'message:2');
      await new HistoricalArchiveSync({ store, blobClient: blob, minUploadIntervalMs: 0, logger }).sync();
      expect(await store.listPendingDeletions()).toEqual([{ objectKey: '123/2026/12/06/messages', id: 'permanent-1' }]);

      failDeletion = false;
      const restarted = new LocalArchiveStore({ rootDir });
      await new HistoricalArchiveSync({ store: restarted, blobClient: blob, minUploadIntervalMs: 0, logger }).sync();
      expect(await restarted.listPendingDeletions()).toEqual([]);
      expect(blob.delete).toHaveBeenCalledWith('permanent-1');
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });

  test('captura mensagens sem conteúdo comum e guarda conteúdo somente em canais de anúncios', async () => {
    const writes = [];
    const store = memoryArchiveStore(writes);
    const client = { channels: { cache: new Map() } };
    const collector = new HistoricalArchiveCollector({
      client, guildId: '123', store, sync: { sync: jest.fn() }, announcementChannelIds: ['20'],
      settings: { enabled: true }, now: () => Date.parse('2026-12-06T12:00:00.000Z'),
    });
    const category = { id: '10', name: 'News', type: 4 };
    const channel = { id: '20', name: 'updates', type: 0, parent: category };
    const message = {
      id: '000123', guildId: '123', channelId: '20', channel, createdTimestamp: Date.parse('2026-12-06T11:59:00.000Z'),
      author: { id: '000456', username: 'bot-author', globalName: 'Bot Author', bot: true },
      content: 'Publicação, com detalhes\nsegunda linha', reference: { messageId: '000789' },
      attachments: { size: 1, values: () => [{ id: '000999', name: 'update.pdf', size: 600, contentType: 'application/pdf', url: 'https://cdn.example/file' }] },
    };
    await collector.recordMessage(message);

    expect(writes).toHaveLength(3);
    expect(writes[0][1]).toBe('messages');
    expect(writes[0][2]).toMatchObject({
      timestamp_utc: '2026-12-06T11:59:00.000Z', message_id: '000123', author_id: '000456', author_is_bot: true,
      category_id: '10', category_name: 'News', reply_to_message_id: '000789', attachment_count: 1,
    });
    expect(writes[0][2]).not.toHaveProperty('content');
    expect(writes[1][1]).toBe('announcements');
    expect(writes[1][2].content).toBe('Publicação, com detalhes\nsegunda linha');
    expect(writes[1][2].attachments_json[0]).toMatchObject({ id: '000999', filename: 'update.pdf' });
    expect(writes[2][1]).toBe('activation');
    expect(writes[2][2]).toMatchObject({ activation_status: 'unknown_tenure', join_id: null, is_webhook: false, is_system_message: false });

    await collector.recordMessage({ ...message, id: 'other-server-message', guildId: '999' });
    expect(writes).toHaveLength(3);
    expect(createMessageRecord(message, Date.now())).not.toHaveProperty('content');
  });

  test('coleta joins, leaves, reações, voz, cargos e snapshots anteriores/posteriores de canais', async () => {
    const writes = [];
    const store = memoryArchiveStore(writes);
    const guild = {
      id: '123', features: [],
      members: { me: { permissions: { has: () => true } } },
      invites: { fetch: jest.fn(async () => new Map()) },
    };
    const client = { guilds: { cache: new Map([['123', guild]]) }, channels: { cache: new Map([
      ['10', { id: '10', name: 'voice-old' }],
      ['11', { id: '11', name: 'voice-new' }],
    ]) } };
    const collector = new HistoricalArchiveCollector({
      client, guildId: '123', store, sync: { sync: jest.fn() }, settings: { enabled: true },
      now: () => Date.parse('2026-12-06T12:00:00.000Z'),
    });
    const user = { id: '000456', username: 'member', globalName: 'Member', bot: false, createdTimestamp: Date.parse('2020-01-01T00:00:00.000Z') };
    const member = { guild: { id: '123' }, user, nickname: 'Nick', joinedTimestamp: Date.parse('2025-01-01T00:00:00.000Z'), pending: false, roles: { cache: new Map([['1', { id: '1', name: '@everyone' }]]) } };
    const oldMember = { ...member, roles: { cache: new Map([['1', { id: '1', name: '@everyone' }]]) } };
    const newMember = { ...member, roles: { cache: new Map([['1', { id: '1', name: '@everyone' }], ['2', { id: '2', name: 'Member' }]]) } };

    await collector.recordMemberJoin(member);
    await collector.recordMemberLeave(member);
    await collector.recordMemberRoles(oldMember, newMember);
    await collector.recordReaction({
      message: { id: '000789', guildId: '123', channelId: '20', channel: { id: '20', name: 'general' } },
      emoji: { id: '000999', name: 'kiryu', animated: false, identifier: 'kiryu:000999' },
    }, user, 'added');
    await collector.recordVoiceState(
      { member, channelId: '10' },
      { member, channelId: '11', selfMute: true, selfDeaf: false, selfVideo: false, streaming: false },
    );
    await collector.recordChannel('updated', {
      id: '20', guildId: '123', name: 'general', type: 0, parentId: null, topic: 'antes', position: 1,
    }, {
      id: '20', guildId: '123', name: 'announcements', type: 0, parentId: null, topic: 'depois', position: 2,
    });

    const byDataset = Object.fromEntries(writes.map(([, dataset, row]) => [dataset + (dataset === 'roles' ? ':' + row.action : ''), row]));
    const eventWrites = writes.filter(([, dataset]) => ['joins', 'leaves', 'roles', 'reactions', 'voice', 'channels'].includes(dataset));
    expect(eventWrites.map(([, dataset]) => dataset)).toEqual(['joins', 'leaves', 'roles', 'reactions', 'voice', 'channels']);
    expect(eventWrites[0][2]).toMatchObject({ member_id: '000456', account_created_at_utc: '2020-01-01T00:00:00.000Z', pending: false });
    expect(eventWrites[0][2].join_id).toMatch(/^join_[a-f0-9]{32}$/);
    expect(eventWrites[1][2].join_id).toBe(eventWrites[0][2].join_id);
    expect(byDataset['roles:added']).toMatchObject({ member_id: '000456', role_id: '2', role_name: 'Member' });
    expect(eventWrites[3][2]).toMatchObject({ action: 'added', message_id: '000789', emoji_id: '000999', user_id: '000456' });
    expect(eventWrites[4][2]).toMatchObject({ action: 'move', old_channel_id: '10', old_channel_name: 'voice-old', new_channel_id: '11', new_channel_name: 'voice-new' });
    expect(eventWrites[5][2]).toMatchObject({ action: 'updated', channel_name: 'announcements' });
    expect(eventWrites[5][2].before_json.topic).toBe('antes');
    expect(eventWrites[5][2].after_json.topic).toBe('depois');
  });

  test('marca a contagem de bots como parcial quando o cache de membros é incompleto', () => {
    const guild = {
      id: '123', name: 'Kiryu test', memberCount: 10,
      members: { cache: new Map([['1', { user: { bot: true } }], ['2', { user: { bot: false } }]]) },
      channels: { cache: new Map() }, roles: { cache: new Map() },
    };
    expect(createServerRecord(guild, Date.parse('2026-12-06T12:00:00.000Z'))).toMatchObject({
      server_name: 'Kiryu test', member_count: 10, bot_count: 1, bot_count_complete: false,
    });
  });

  test('falha na observação de convites não impede a sincronização dos outros arquivos históricos', async () => {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const collector = new HistoricalArchiveCollector({
      client: { guilds: { cache: new Map() } },
      guildId: '123',
      store: memoryArchiveStore(),
      sync: { sync: jest.fn() },
      now: () => Date.parse('2026-12-06T12:00:00.000Z'),
      logger,
    });
    collector.acquisition.tick = jest.fn().mockRejectedValue(new Error('invite endpoint unavailable'));
    collector.safeSync = jest.fn().mockResolvedValue({ uploaded: 1, pending: 0 });

    await expect(collector.tick()).resolves.toEqual({ uploaded: 1, pending: 0 });
    expect(collector.safeSync).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('observação de convites falhou'));
  });

  test('registra inicialização, lacuna após queda e encerramento limpo', async () => {
    const rootDir = await makeTempDir();
    try {
      const store = new LocalArchiveStore({ rootDir });
      await store.setRuntimeState({ cleanShutdown: false, lastHeartbeatUtc: '2026-12-06T11:00:00.000Z' });
      const client = new EventEmitter();
      const guild = {
        id: '123', name: 'Kiryu test', memberCount: 0,
        members: { cache: new Map() }, channels: { cache: new Map() }, roles: { cache: new Map() },
      };
      client.guilds = { cache: new Map([['123', guild]]) };
      client.channels = { cache: new Map() };
      const collector = new HistoricalArchiveCollector({
        client, guildId: '123', store, sync: { sync: jest.fn().mockResolvedValue({ pending: 0 }) },
        settings: { enabled: true }, now: () => Date.parse('2026-12-06T12:00:00.000Z'),
        logger: { warn: jest.fn(), error: jest.fn() },
      });

      await collector.start();
      expect(client.listenerCount('shardDisconnect')).toBe(1);
      await collector.stop();
      expect(client.listenerCount('shardDisconnect')).toBe(0);
      expect((await store.getRuntimeState()).cleanShutdown).toBe(true);
      const uptimePath = store.partitionPath('123', '2026-12-06T12:00:00.000Z', 'uptime').filePath;
      const events = (await fs.readFile(uptimePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).row.event);
      expect(events).toEqual(expect.arrayContaining(['process_interruption_detected', 'startup', 'gateway_connected', 'process_shutdown']));
    } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
  });
});
