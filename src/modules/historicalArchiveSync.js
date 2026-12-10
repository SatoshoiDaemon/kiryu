const fs = require('node:fs/promises');
const path = require('node:path');
const { SquareCloudBlob } = require('@squarecloud/blob');

const MIN_BLOB_OBJECT_BYTES = 512;
const MAX_SINGLE_UPLOAD_BYTES = 100 * 1024 * 1024;
const HOBBY_STANDARD_UPLOAD_INTERVAL_MS = 1100;

function blobErrorCode(error) {
  return String(error?.code || error?.name || 'BLOB_ERROR').slice(0, 80);
}

class HistoricalArchiveSync {
  constructor({ store, apiKey = () => process.env.SQUARECLOUD_API_KEY, blobClient, minUploadIntervalMs = HOBBY_STANDARD_UPLOAD_INTERVAL_MS, minimumObjectBytes = MIN_BLOB_OBJECT_BYTES, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), logger = console } = {}) {
    if (!store) throw new TypeError('store é obrigatório para sincronizar o arquivo histórico.');
    this.store = store;
    this.apiKey = apiKey;
    this.blobClient = blobClient || null;
    this.minUploadIntervalMs = Math.max(0, Number(minUploadIntervalMs) || 0);
    this.minimumObjectBytes = Math.max(MIN_BLOB_OBJECT_BYTES, Number(minimumObjectBytes) || MIN_BLOB_OBJECT_BYTES);
    this.sleep = sleep;
    this.logger = logger;
    this.lastUploadAt = 0;
    this.running = null;
  }

  getClient() {
    if (this.blobClient) return this.blobClient;
    const key = typeof this.apiKey === 'function' ? this.apiKey() : this.apiKey;
    if (!key) throw Object.assign(new Error('SQUARECLOUD_API_KEY ausente.'), { code: 'BLOB_NOT_CONFIGURED' });
    this.blobClient = new SquareCloudBlob(key, { maxRetries: 2 });
    return this.blobClient;
  }

  async throttleUpload() {
    const elapsed = Date.now() - this.lastUploadAt;
    if (this.lastUploadAt && elapsed < this.minUploadIntervalMs) await this.sleep(this.minUploadIntervalMs - elapsed);
  }

  async deletePendingVersions(client) {
    const pending = await this.store.listPendingDeletions();
    for (const { objectKey, id } of pending) {
      try {
        await client.delete(id);
        await this.store.acknowledgeRemoteDeletion(objectKey, id);
      } catch (error) {
        if (['OBJECT_NOT_FOUND', 'NOT_FOUND'].includes(String(error?.code))) {
          await this.store.acknowledgeRemoteDeletion(objectKey, id);
          continue;
        }
        this.logger.warn('A limpeza de uma versão antiga do arquivo histórico será repetida (' + blobErrorCode(error) + ').');
      }
    }
  }

  async assertNoAutomaticDeletionRule(client, partitions) {
    const objectKeys = new Set(partitions.map((partition) => partition.objectKey));
    for (const key of await this.store.listRemoteObjectKeys()) objectKeys.add(key);
    if (!objectKeys.size) return;
    if (!client.rules?.get) throw Object.assign(new Error('Não foi possível verificar regras de retenção do Blob.'), { code: 'BLOB_RULES_CHECK_UNAVAILABLE' });
    const rules = await client.rules.get();
    const prefixes = [...objectKeys].map((key) => {
      const [guildId, year, month, day] = key.split('/');
      return ['Kiryu', guildId, year, month, day].join('/');
    });
    const conflict = (rules || []).find((rule) => {
      if (!(Number(rule.delete_after_days) > 0)) return false;
      const rulePrefix = String(rule.prefix || '').replace(/\/+$/, '');
      return prefixes.some((prefix) => !rulePrefix || prefix === rulePrefix || prefix.startsWith(rulePrefix + '/'));
    });
    if (conflict) {
      throw Object.assign(new Error('Uma regra de exclusão automática cobre arquivos do arquivo histórico.'), { code: 'ARCHIVE_RETENTION_RULE_CONFLICT' });
    }
  }

  async reconcileRemoteVersions(client) {
    const targets = await this.store.listReconciliationTargets();
    if (!targets.length) return;
    if (typeof client.list !== 'function') throw Object.assign(new Error('Não foi possível reconciliar versões privadas do Blob.'), { code: 'BLOB_LIST_UNAVAILABLE' });
    for (const target of targets) {
      const [guildId, year, month, day, dataset] = target.objectKey.split('/');
      const prefix = ['Kiryu', guildId, year, month, day].join('/');
      const strayIds = [];
      for await (const object of client.list({ prefix: prefix + '/', private: true })) {
        if (object.private !== true || !object.id || object.id === target.id) continue;
        const details = await client.info(object.id);
        if (details.private === true && details.original_name === dataset + '.csv') strayIds.push(object.id);
      }
      await this.store.queueRemoteDeletions(target.objectKey, strayIds);
      await this.store.markReconciliationComplete(target.objectKey);
    }
    await this.deletePendingVersions(client);
  }

  async sync() {
    if (this.running) return this.running;
    this.running = this.runSync().finally(() => { this.running = null; });
    return this.running;
  }

  async runSync() {
    await this.store.init();
    const client = this.getClient();
    await this.deletePendingVersions(client);
    const partitions = await this.store.listDirtyPartitions();
    await this.assertNoAutomaticDeletionRule(client, partitions);
    await this.reconcileRemoteVersions(client);
    let uploadedCount = 0;
    let tooSmallCount = 0;
    for (const partition of partitions) {
      let snapshot;
      try {
        snapshot = await this.store.createCsvSnapshot(partition, { minimumBytes: this.minimumObjectBytes });
        if (snapshot.byteLength < this.minimumObjectBytes) {
          tooSmallCount += 1;
          await fs.rm(snapshot.path, { force: true });
          continue;
        }

        const previous = await this.store.getRemoteEntry(partition.objectKey);
        if (previous?.sha256 === snapshot.sha256) {
          await this.store.markRemoteSnapshot(partition.objectKey, {
            id: previous.id,
            sha256: snapshot.sha256,
            syncedOffset: snapshot.sourceOffset,
          });
          await this.reconcileRemoteVersions(client);
          continue;
        }

        await this.throttleUpload();
        const uploaded = await client.put(snapshot.path, {
          name: partition.dataset,
          filename: partition.dataset + '.csv',
          mime_type: 'text/csv',
          prefix: ['Kiryu', partition.guildId, partition.year, partition.month, partition.day].join('/'),
          private: true,
          security_hash: true,
          checksum_sha256: snapshot.sha256,
        });
        this.lastUploadAt = Date.now();
        if (!uploaded?.id) throw new Error('O Square Cloud Blob não retornou o ID do arquivo enviado.');
        if (uploaded.private !== true || uploaded.url !== null) {
          try { await client.delete(uploaded.id); }
          catch { this.logger.error('Um upload do arquivo histórico não confirmou privacidade e não pôde ser removido automaticamente.'); }
          throw new Error('O Square Cloud Blob não confirmou que o objeto foi criado como privado.');
        }

        let currentId = uploaded.id;
        try {
          const [persistent] = await client.update(uploaded.id, { expire: null });
          if (!persistent?.ok || !persistent.id || persistent.private !== true || persistent.url !== null || persistent.expires_at !== null) {
            throw Object.assign(new Error('O Blob não confirmou a persistência sem expiração.'), { code: persistent?.code || 'PERSISTENCE_NOT_CONFIRMED' });
          }
          currentId = persistent.id;
        } catch (error) {
          await client.delete(uploaded.id).catch(() => {});
          throw error;
        }

        try {
          await this.store.markRemoteSnapshot(partition.objectKey, {
            id: currentId,
            sha256: snapshot.sha256,
            syncedOffset: snapshot.sourceOffset,
          });
        } catch (error) {
          await client.delete(currentId).catch(() => {});
          throw error;
        }
        await this.reconcileRemoteVersions(client);
        uploadedCount += 1;
      } catch (error) {
        this.logger.warn('A sincronização histórica será repetida no próximo intervalo (' + blobErrorCode(error) + ').');
        break;
      } finally {
        if (snapshot?.path) await fs.rm(snapshot.path, { force: true }).catch(() => {});
      }
    }

    await this.deletePendingVersions(client);
    const [dirty, pendingDeletions, reconciliation] = await Promise.all([
      this.store.listDirtyPartitions(),
      this.store.listPendingDeletions(),
      this.store.listReconciliationTargets(),
    ]);
    return { uploaded: uploadedCount, tooSmall: tooSmallCount, pending: dirty.length + pendingDeletions.length + reconciliation.length };
  }
}

module.exports = {
  MIN_BLOB_OBJECT_BYTES,
  MAX_SINGLE_UPLOAD_BYTES,
  HOBBY_STANDARD_UPLOAD_INTERVAL_MS,
  blobErrorCode,
  HistoricalArchiveSync,
};
