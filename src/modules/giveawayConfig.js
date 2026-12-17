const { validateReward, TEMPLATE_TYPES, ZONE } = require('./giveawayService');
const { ORB_TYPES } = require('./economyUtils');

function rewardTemplates() {
  return TEMPLATE_TYPES.map((type) => ({ key: type, name: ({ xp: 'XP', fragments: 'Fragmentos', orbs: 'Orbes', attributes: 'Atributos', races: 'Raça Especial', unique: 'Elemento único', custom: 'Recompensa personalizada' })[type],
    type, resourceId: type === 'orbs' ? ORB_TYPES[0] : '', min: 1, max: 1, weight: 1, winners: 1,
    enabled: false, delivery: ['xp', 'fragments', 'orbs'].includes(type) ? 'automatic' : 'manual' }));
}
function roleIds(text) {
  const ids = [...new Set(String(text || '').split(/[\s,]+/).filter(Boolean))];
  if (ids.some((id) => !/^\d{17,20}$/.test(id))) throw new RangeError('Informe IDs de cargos válidos.');
  return ids;
}
function parseBenefits(text) {
  const rows = String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  return rows.map((line) => {
    const [roleId, value, extra] = line.split('=');
    const entries = Number(value);
    if (!/^\d{17,20}$/.test(roleId) || extra || !Number.isSafeInteger(entries) || entries < 1 || entries > 1000 || seen.has(roleId)) throw new RangeError('Use um cargo por linha no formato ID=entradas, sem repetições.');
    seen.add(roleId);
    return { roleId, entries };
  });
}
function parseSchedule({ times, weekdays, closeTime, startDate, title }) {
  const validTime = (t) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t);
  const list = [...new Set(times.split(',').map((s) => s.trim()).filter(Boolean))];
  const days = [...new Set(weekdays.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!list.length || list.length > 24 || !list.every(validTime) || !validTime(closeTime)) throw new RangeError('Informe horários válidos no formato HH:mm.');
  if (!days.length || days.some((d) => !/^[0-6]$/.test(d))) throw new RangeError('Informe dias de 0 (domingo) a 6 (sábado).');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !Number.isFinite(Date.parse(startDate)) || new Date(startDate).toISOString().slice(0, 10) !== startDate) throw new RangeError('Data inicial inválida.');
  if (!title.trim() || title.length > 120) throw new RangeError('Título inválido.');
  return { times: list, weekdays: days.map(Number), closeTime, startDate, title: title.trim(), timezone: ZONE };
}
function parseCatalog(text) {
  let rewards;
  try { rewards = JSON.parse(text); } catch { throw new RangeError('O catálogo deve ser uma lista JSON válida.'); }
  if (!Array.isArray(rewards) || rewards.length > 50) throw new RangeError('Informe uma lista com até 50 recompensas.');
  if (JSON.stringify(rewards, null, 1).length > 4000) throw new RangeError('O catálogo deve caber em 4.000 caracteres.');
  const keys = new Set();
  for (const r of rewards) {
    validateReward(r);
    if (typeof r.enabled !== 'boolean' || !/^[a-zA-Z0-9_-]{1,50}$/.test(r.key) || keys.has(r.key)) throw new RangeError('Cada recompensa precisa de uma chave única e enabled booleano.');
    keys.add(r.key);
  }
  return rewards;
}
function assertReady(settings, logChannelId) {
  if (!settings.channelId || !settings.rewards?.some((r) => r.enabled)) throw new RangeError('Configure o canal e habilite ao menos uma recompensa.');
  for (const r of settings.rewards.filter((r) => r.enabled)) {
    validateReward(r);
    if (r.delivery === 'manual' && !logChannelId) throw new RangeError('Configure o canal de premiações para entregas manuais.');
  }
}
module.exports = { rewardTemplates, roleIds, parseBenefits, parseSchedule, parseCatalog, assertReady };
