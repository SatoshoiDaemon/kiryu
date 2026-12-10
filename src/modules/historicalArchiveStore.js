const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');

const SCHEMAS = Object.freeze({
  messages: ['server_id', 'timestamp_utc', 'message_id', 'author_id', 'author_name', 'author_global_name', 'channel_id', 'channel_name', 'category_id', 'category_name', 'author_is_bot', 'reply_to_message_id', 'attachment_count'],
  joins: ['server_id', 'timestamp_utc', 'member_id', 'member_name', 'member_global_name', 'nickname', 'account_created_at_utc', 'is_bot', 'joined_at_utc', 'role_ids_json', 'pending', 'join_id', 'invite_code', 'invite_creator_id', 'invite_creator_name', 'invite_created_at_utc', 'invite_channel_id', 'invite_channel_name', 'source_type', 'attribution_method', 'attribution_certainty', 'attribution_evidence_json', 'observation_status'],
  leaves: ['server_id', 'timestamp_utc', 'member_id', 'member_name', 'member_global_name', 'nickname', 'account_created_at_utc', 'is_bot', 'joined_at_utc', 'role_ids_json', 'pending', 'join_id', 'join_timestamp_utc', 'leave_timestamp_utc', 'observation_status'],
  announcements: ['server_id', 'timestamp_utc', 'message_id', 'author_id', 'author_name', 'author_global_name', 'channel_id', 'channel_name', 'content', 'attachments_json', 'reply_to_message_id'],
  reactions: ['server_id', 'timestamp_utc', 'action', 'message_id', 'channel_id', 'channel_name', 'user_id', 'user_name', 'is_bot', 'emoji_id', 'emoji_name', 'emoji_animated', 'emoji_identifier'],
  voice: ['server_id', 'timestamp_utc', 'action', 'member_id', 'member_name', 'is_bot', 'old_channel_id', 'old_channel_name', 'new_channel_id', 'new_channel_name', 'self_mute', 'self_deaf', 'self_video', 'streaming'],
  roles: ['server_id', 'timestamp_utc', 'action', 'member_id', 'member_name', 'is_bot', 'role_id', 'role_name'],
  channels: ['server_id', 'timestamp_utc', 'action', 'channel_id', 'channel_name', 'channel_type', 'before_json', 'after_json'],
  server: ['server_id', 'timestamp_utc', 'server_name', 'member_count', 'bot_count', 'bot_count_complete', 'channel_count', 'role_count', 'boost_count', 'boost_level', 'owner_id', 'preferred_locale', 'verification_level', 'vanity_url_code', 'description', 'metadata_json'],
  uptime: ['server_id', 'timestamp_utc', 'event', 'shard_id', 'previous_heartbeat_utc', 'details_json'],
  invites: ['server_id', 'timestamp_utc', 'event_type', 'observation_source', 'invite_code', 'creator_id', 'creator_name', 'channel_id', 'channel_name', 'created_at_utc', 'expires_at_utc', 'max_uses', 'uses_before', 'uses_after', 'temporary', 'is_vanity', 'metadata_json', 'evidence_json', 'archive_row_kind', 'archive_metadata_json'],
  activation: ['server_id', 'timestamp_utc', 'member_id', 'member_name', 'join_id', 'join_timestamp_utc', 'message_timestamp_utc', 'message_id', 'channel_id', 'channel_name', 'category_id', 'category_name', 'is_bot', 'is_system_message', 'is_webhook', 'webhook_id', 'activation_status', 'observation_status', 'candidate_join_id', 'archive_row_kind', 'archive_metadata_json'],
});

for (const schema of Object.values(SCHEMAS)) {
  if (!schema.includes('archive_row_kind')) schema.push('archive_row_kind', 'archive_metadata_json');
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function serializeCsv(dataset, records) {
  const columns = SCHEMAS[dataset];
  if (!columns) throw new RangeError('Tipo de arquivo histórico desconhecido: ' + dataset);
  const lines = [columns.map(csvCell).join(',')];
  for (const record of records) {
    lines.push(columns.map((column) => csvCell(record[column] ?? (column === 'archive_row_kind' ? 'event' : null))).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function getUtcDateParts(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new RangeError('Timestamp UTC inválido para o arquivo histórico.');
  const [year, month, day] = date.toISOString().slice(0, 10).split('-');
  return { year, month, day };
}

function logicalObjectKey(guildId, year, month, day, dataset) {
  return [String(guildId), year, month, day, dataset].join('/');
}

class LocalArchiveStore {
  constructor({ rootDir }) {
    if (!rootDir) throw new TypeError('rootDir é obrigatório para o arquivo histórico local.');
    this.rootDir = path.resolve(rootDir);
    this.statePath = path.join(this.rootDir, 'sync-state.json');
    this.state = { version: 1, remoteObjects: {}, runtime: { cleanShutdown: true, lastHeartbeatUtc: null }, operationsByGuild: {}, pendingOperations: {} };
    this.initPromise = null;
    this.stateQueue = Promise.resolve();
    this.fileQueues = new Map();
    this.seenKeys = new Map();
    this.activeDateByGuild = new Map();
    this.snapshotCounter = 0;
  }

  async init() {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await fsp.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
        await fsp.chmod(this.rootDir, 0o700);
        let content;
        try { content = await fsp.readFile(this.statePath, 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (content) await fsp.chmod(this.statePath, 0o600);
        if (content) {
          const loaded = JSON.parse(content);
          if (!loaded || loaded.version !== 1 || typeof loaded.remoteObjects !== 'object') {
            throw new Error('O estado local do arquivo histórico não tem um formato reconhecido.');
          }
          this.state = {
            version: 1,
            remoteObjects: loaded.remoteObjects || {},
            runtime: { cleanShutdown: true, lastHeartbeatUtc: null, ...(loaded.runtime || {}) },
            operationsByGuild: loaded.operationsByGuild || {},
            pendingOperations: loaded.pendingOperations || {},
          };
        }
        await this.cleanupSnapshots();
      })();
    }
    return this.initPromise;
  }

  async cleanupSnapshots() {
    const directory = path.join(this.rootDir, '.outbox');
    try { await fsp.rm(directory, { recursive: true, force: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  partitionPath(guildId, timestamp, dataset) {
    if (!SCHEMAS[dataset]) throw new RangeError('Tipo de arquivo histórico desconhecido: ' + dataset);
    const parts = getUtcDateParts(timestamp);
    const base = path.join(this.rootDir, String(guildId), parts.year, parts.month, parts.day);
    return { ...parts, dataset, filePath: path.join(base, dataset + '.jsonl'), objectKey: logicalObjectKey(guildId, parts.year, parts.month, parts.day, dataset), guildId: String(guildId) };
  }

  enqueueFile(filePath, operation) {
    const previous = this.fileQueues.get(filePath) || Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    const tracked = task.finally(() => {
      if (this.fileQueues.get(filePath) === tracked) this.fileQueues.delete(filePath);
    });
    this.fileQueues.set(filePath, tracked.catch(() => {}));
    return task;
  }

  async loadIndex(filePath) {
    const cached = this.seenKeys.get(filePath);
    if (cached) return cached;
    const keys = new Set();
    let pending = Buffer.alloc(0);
    let validBytes = 0;
    try {
      for await (const chunk of fs.createReadStream(filePath)) {
        const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let start = 0;
        let newline;
        while ((newline = data.indexOf(0x0a, start)) !== -1) {
          const line = data.subarray(start, newline).toString('utf8');
          if (line) {
            const entry = JSON.parse(line);
            if (entry && typeof entry.key === 'string') keys.add(entry.key);
          }
          validBytes += newline - start + 1;
          start = newline + 1;
        }
        pending = Buffer.from(data.subarray(start));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (pending.length) {
      const handle = await fsp.open(filePath, 'r+').catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (handle) {
        try { await handle.truncate(validBytes); await handle.sync(); }
        finally { await handle.close(); }
      }
    }
    this.seenKeys.set(filePath, keys);
    return keys;
  }

  pruneIndexes(guildId, dateKey) {
    const previous = this.activeDateByGuild.get(guildId);
    this.activeDateByGuild.set(guildId, dateKey);
    if (previous && previous !== dateKey) {
      for (const filePath of this.seenKeys.keys()) {
        const relative = path.relative(this.rootDir, filePath).split(path.sep);
        if (relative[0] === guildId && relative.slice(1, 4).join('-') !== dateKey) this.seenKeys.delete(filePath);
      }
    }
  }

  async append(guildId, dataset, record, dedupeKey) {
    await this.init();
    const row = { ...record, server_id: String(guildId), archive_row_kind: record.archive_row_kind || 'event' };
    const partition = this.partitionPath(guildId, row.timestamp_utc, dataset);
    const dateKey = [partition.year, partition.month, partition.day].join('-');
    this.pruneIndexes(partition.guildId, dateKey);
    const key = String(dedupeKey || crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex'));
    const jsonLine = JSON.stringify({ key, row }) + '\n';
    return this.enqueueFile(partition.filePath, async () => {
      await fsp.mkdir(path.dirname(partition.filePath), { recursive: true, mode: 0o700 });
      await fsp.chmod(path.dirname(partition.filePath), 0o700);
      const keys = await this.loadIndex(partition.filePath);
      if (keys.has(key)) return false;
      const handle = await fsp.open(partition.filePath, 'a', 0o600);
      try { await handle.chmod(0o600); await handle.writeFile(jsonLine, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      keys.add(key);
      return true;
    });
  }

  async listDirtyPartitions() {
    await this.init();
    const partitions = [];
    const visit = async (directory, depth) => {
      let entries;
      try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory() && depth < 4) await visit(fullPath, depth + 1);
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const dataset = entry.name.slice(0, -'.jsonl'.length);
        if (!SCHEMAS[dataset]) continue;
        const parts = path.relative(this.rootDir, fullPath).split(path.sep);
        if (parts.length !== 5) continue;
        const [guildId, year, month, day] = parts;
        if (!/^\d+$/.test(guildId) || !/^\d{4}$/.test(year) || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) continue;
        const stat = await fsp.stat(fullPath);
        const objectKey = logicalObjectKey(guildId, year, month, day, dataset);
        const remote = this.state.remoteObjects[objectKey];
        if (stat.size > Number(remote?.syncedOffset || 0)) {
          partitions.push({ guildId, year, month, day, dataset, filePath: fullPath, objectKey, localBytes: stat.size });
        }
      }
    };
    await visit(this.rootDir, 0);
    return partitions.sort((a, b) => a.objectKey.localeCompare(b.objectKey));
  }

  async pruneSyncedBefore(utcDate) {
    await this.init();
    const cutoff = String(utcDate).slice(0, 10);
    let removed = 0;
    const visit = async (directory, depth) => {
      let entries;
      try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory() && depth < 4) {
          await visit(fullPath, depth + 1);
          const remaining = await fsp.readdir(fullPath).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
          if (remaining.length === 0) await fsp.rmdir(fullPath).catch(() => {});
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const parts = path.relative(this.rootDir, fullPath).split(path.sep);
        if (parts.length !== 5) continue;
        const [guildId, year, month, day] = parts;
        const date = [year, month, day].join('-');
        if (date >= cutoff) continue;
        const dataset = entry.name.slice(0, -'.jsonl'.length);
        const objectKey = logicalObjectKey(guildId, year, month, day, dataset);
        const remote = this.state.remoteObjects[objectKey];
        const size = (await fsp.stat(fullPath)).size;
        if (!remote?.id || Number(remote.syncedOffset) < size || (remote.pendingDeleteIds || []).length) continue;
        await fsp.rm(fullPath);
        this.seenKeys.delete(fullPath);
        removed += 1;
      }
    };
    await visit(this.rootDir, 0);
    return removed;
  }

  async createCsvSnapshot(partition, { minimumBytes = 0 } = {}) {
    await this.init();
    return this.enqueueFile(partition.filePath, async () => {
      await this.loadIndex(partition.filePath);
      const sourceOffset = (await fsp.stat(partition.filePath)).size;
      const directory = path.join(this.rootDir, '.outbox');
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsp.chmod(directory, 0o700);
      const snapshotPath = path.join(directory, crypto.randomUUID() + '-' + partition.dataset + '.csv');
      const hash = crypto.createHash('sha256');
      let byteLength = 0;
      let dataRows = 0;
      const output = fs.createWriteStream(snapshotPath, { flags: 'wx', mode: 0o600 });
      output.on('error', () => {});
      const write = async (content) => {
        const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        hash.update(buffer);
        byteLength += buffer.length;
        await new Promise((resolve, reject) => output.write(buffer, (error) => error ? reject(error) : resolve()));
      };
      try {
        await write(SCHEMAS[partition.dataset].join(',') + '\r\n');
        let pending = Buffer.alloc(0);
        if (sourceOffset > 0) {
          const input = fs.createReadStream(partition.filePath, { start: 0, end: sourceOffset - 1 });
          for await (const chunk of input) {
            const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            let start = 0;
            let newline;
            while ((newline = data.indexOf(0x0a, start)) !== -1) {
              const line = data.subarray(start, newline).toString('utf8');
              if (line) {
                const entry = JSON.parse(line);
                await write(SCHEMAS[partition.dataset].map((column) => csvCell(entry.row?.[column] ?? (column === 'archive_row_kind' ? 'event' : null))).join(',') + '\r\n');
                dataRows += 1;
              }
              start = newline + 1;
            }
            pending = Buffer.from(data.subarray(start));
          }
        }
        if (pending.length) throw new Error('O arquivo local terminou com um registro incompleto.');
        let padded = false;
        if (dataRows > 0 && byteLength < minimumBytes) {
          const metadata = { reason: 'square_cloud_blob_minimum_object_size', minimum_bytes: minimumBytes, data_rows: dataRows, padding: '' };
          const row = () => SCHEMAS[partition.dataset].map((column) => csvCell(column === 'archive_row_kind' ? 'file_metadata' : column === 'archive_metadata_json' ? metadata : null)).join(',');
          const baseLength = byteLength + Buffer.byteLength('\r\n' + row(), 'utf8');
          metadata.padding = '0'.repeat(Math.max(0, minimumBytes - baseLength));
          await write('\r\n' + row());
          padded = true;
        }
        await new Promise((resolve, reject) => {
          output.once('error', reject);
          output.end(resolve);
        });
        return { path: snapshotPath, sourceOffset, byteLength, sha256: hash.digest('hex'), dataRows, padded };
      } catch (error) {
        output.destroy();
        await fsp.rm(snapshotPath, { force: true }).catch(() => {});
        throw error;
      }
    });
  }

  async getRemoteEntry(objectKey) {
    await this.init();
    await this.stateQueue;
    return this.state.remoteObjects[objectKey] ? structuredClone(this.state.remoteObjects[objectKey]) : null;
  }

  async getOperationalState(guildId) {
    await this.init();
    await this.stateQueue;
    return structuredClone(this.state.operationsByGuild[String(guildId)] || { inviteBaselineValid: false, invites: {}, vanity: null, deletedInviteCandidates: [], memberStays: {} });
  }

  async setOperationalState(guildId, operationalState) {
    return this.updateState((state) => {
      state.operationsByGuild ||= {};
      state.operationsByGuild[String(guildId)] = structuredClone(operationalState);
    });
  }

  async recoverPendingOperations() {
    await this.init();
    await this.stateQueue;
    const pending = Object.entries(this.state.pendingOperations || {}).map(([id, operation]) => ({ id, ...structuredClone(operation) }));
    for (const operation of pending) {
      for (const record of operation.records || []) await this.append(operation.guildId, record.dataset, record.row, record.dedupeKey);
      await this.updateState((state) => {
        state.operationsByGuild ||= {};
        state.operationsByGuild[String(operation.guildId)] = operation.operationalState;
        delete state.pendingOperations[operation.id];
      });
    }
    return pending.length;
  }

  async commitOperationalRecords(guildId, records, operationalState) {
    await this.init();
    await this.recoverPendingOperations();
    const id = crypto.randomUUID();
    await this.updateState((state) => {
      state.pendingOperations ||= {};
      state.pendingOperations[id] = { guildId: String(guildId), records: structuredClone(records), operationalState: structuredClone(operationalState) };
    });
    for (const record of records) await this.append(guildId, record.dataset, record.row, record.dedupeKey);
    await this.updateState((state) => {
      state.operationsByGuild ||= {};
      state.operationsByGuild[String(guildId)] = structuredClone(operationalState);
      delete state.pendingOperations[id];
    });
    return records.length;
  }

  updateState(mutator) {
    const task = this.stateQueue.then(async () => {
      const next = structuredClone(this.state);
      await mutator(next);
      const temporaryPath = this.statePath + '.' + process.pid + '-' + crypto.randomUUID() + '.tmp';
      const handle = await fsp.open(temporaryPath, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(next), 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await fsp.rename(temporaryPath, this.statePath);
      this.state = next;
    });
    this.stateQueue = task.catch(() => {});
    return task;
  }

  async markRemoteSnapshot(objectKey, { id, sha256, syncedOffset }) {
    if (!id) throw new TypeError('O Square Cloud Blob não retornou um ID de objeto.');
    return this.updateState((state) => {
      const previous = state.remoteObjects[objectKey] || {};
      const pendingDeleteIds = new Set(previous.pendingDeleteIds || []);
      if (previous.id && previous.id !== id) pendingDeleteIds.add(previous.id);
      state.remoteObjects[objectKey] = { id, sha256, syncedOffset, pendingDeleteIds: [...pendingDeleteIds], reconciliationNeeded: true };
    });
  }

  async queueRemoteDeletions(objectKey, ids) {
    return this.updateState((state) => {
      const entry = state.remoteObjects[objectKey];
      if (!entry) return;
      entry.pendingDeleteIds = [...new Set([...(entry.pendingDeleteIds || []), ...ids.filter(Boolean)])];
    });
  }

  async markReconciliationComplete(objectKey) {
    return this.updateState((state) => {
      const entry = state.remoteObjects[objectKey];
      if (entry) entry.reconciliationNeeded = false;
    });
  }

  async acknowledgeRemoteDeletion(objectKey, id) {
    return this.updateState((state) => {
      const entry = state.remoteObjects[objectKey];
      if (entry) entry.pendingDeleteIds = (entry.pendingDeleteIds || []).filter((candidate) => candidate !== id);
    });
  }

  async listPendingDeletions() {
    await this.init();
    await this.stateQueue;
    return Object.entries(this.state.remoteObjects).flatMap(([objectKey, entry]) =>
      (entry.pendingDeleteIds || []).map((id) => ({ objectKey, id })));
  }

  async listRemoteObjectKeys() {
    await this.init();
    await this.stateQueue;
    return Object.keys(this.state.remoteObjects);
  }

  async listReconciliationTargets() {
    await this.init();
    await this.stateQueue;
    return Object.entries(this.state.remoteObjects)
      .filter(([, entry]) => entry.reconciliationNeeded && entry.id)
      .map(([objectKey, entry]) => ({ objectKey, id: entry.id }));
  }

  async getRuntimeState() {
    await this.init();
    await this.stateQueue;
    return structuredClone(this.state.runtime);
  }

  async setRuntimeState(runtime) {
    return this.updateState((state) => { state.runtime = { ...state.runtime, ...runtime }; });
  }
}

module.exports = { SCHEMAS, csvCell, serializeCsv, getUtcDateParts, logicalObjectKey, LocalArchiveStore };
