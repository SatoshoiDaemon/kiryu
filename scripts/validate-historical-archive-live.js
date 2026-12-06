require('dotenv').config({ quiet: true });

const { createHash, randomUUID } = require('node:crypto');
const { SquareCloudBlob } = require('@squarecloud/blob');

async function main() {
  const apiKey = process.env.SQUARECLOUD_API_KEY;
  const guildId = process.env.SERVER_ID;
  if (!apiKey) throw Object.assign(new Error('SQUARECLOUD_API_KEY ausente.'), { code: 'CONFIGURATION_MISSING' });
  if (!/^\d+$/.test(String(guildId || ''))) throw Object.assign(new Error('SERVER_ID ausente ou inválido.'), { code: 'CONFIGURATION_MISSING' });

  const blob = new SquareCloudBlob(apiKey, { maxRetries: 2 });
  const content = Buffer.from('record_id,payload\r\n1,"' + 'x'.repeat(560) + '"\r\n', 'utf8');
  const [year, month, day] = new Date().toISOString().slice(0, 10).split('-');
  const archivePrefix = ['Kiryu', guildId, year, month, day].join('/');
  const rules = await blob.rules.get();
  const conflictsWithRetention = (rules || []).some((rule) => {
    if (!(Number(rule.delete_after_days) > 0)) return false;
    const rulePrefix = String(rule.prefix || '').replace(/\/+$/, '');
    return !rulePrefix || archivePrefix === rulePrefix || archivePrefix.startsWith(rulePrefix + '/');
  });
  if (conflictsWithRetention) throw Object.assign(new Error('Uma regra de exclusão automática cobre o prefixo do arquivo histórico.'), { code: 'ARCHIVE_RETENTION_RULE_CONFLICT' });

  const prefix = ['Kiryu', guildId, '_validation'].join('/');
  const objectIds = [];
  try {
    const uploaded = await blob.put(content, {
      name: 'historical-validation-' + randomUUID(),
      filename: 'validation.csv',
      mime_type: 'text/csv',
      prefix,
      private: true,
      security_hash: true,
      checksum_sha256: createHash('sha256').update(content).digest('hex'),
    });
    objectIds.push(uploaded.id);
    if (uploaded.private !== true || uploaded.url !== null) {
      throw Object.assign(new Error('O upload não foi confirmado como privado.'), { code: 'PRIVACY_NOT_CONFIRMED' });
    }

    const [persistent] = await blob.update(uploaded.id, { expire: null });
    if (!persistent?.ok || persistent.private !== true || persistent.url !== null || persistent.expires_at !== null) {
      throw Object.assign(new Error('A atualização não confirmou armazenamento permanente e privado.'), { code: persistent?.code || 'PERSISTENCE_NOT_CONFIRMED' });
    }
    if (persistent.id && persistent.id !== uploaded.id) objectIds.push(persistent.id);
    const objectInfo = await blob.info(persistent.id);
    if (objectInfo.private !== true || objectInfo.url !== null || objectInfo.expires_at !== null) {
      throw Object.assign(new Error('A leitura de metadados não confirmou privacidade e retenção permanente.'), { code: 'OBJECT_STATE_NOT_CONFIRMED' });
    }

    const link = await blob.downloadUrl(persistent.id, { expires: 600 });
    const response = await fetch(link.url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw Object.assign(new Error('O download privado de validação falhou.'), { code: 'PRIVATE_DOWNLOAD_FAILED' });
    const downloaded = Buffer.from(await response.arrayBuffer());
    if (!downloaded.equals(content)) throw Object.assign(new Error('O conteúdo baixado difere do CSV enviado.'), { code: 'CONTENT_MISMATCH' });

    await blob.delete(persistent.id);
    objectIds.length = 0;
    process.stdout.write('Validação real concluída: CSV privado, sem expiração, download íntegro e objeto temporário removido.\n');
  } finally {
    for (const id of [...new Set(objectIds)].reverse()) {
      await blob.delete(id).catch(() => {});
    }
  }
}

main().catch((error) => {
  process.stderr.write('Validação real do Blob falhou (' + String(error?.code || error?.name || 'UNKNOWN_ERROR') + ').\n');
  process.exitCode = 1;
});
