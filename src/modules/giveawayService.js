const { randomInt, createHash } = require('node:crypto');
const { ButtonBuilder, ButtonStyle, ActionRowBuilder, MessageFlags } = require('discord.js');
const { Giveaway, GuildConfig, AdminAudit } = require('../database');
const { createContainer } = require('./components');
const config = require('../config');
const { ORB_TYPES } = require('./economyUtils');

const ZONE = 'America/Sao_Paulo';
const AUTO_TYPES = ['xp', 'fragments', 'orbs'];
const TEMPLATE_TYPES = ['xp', 'fragments', 'orbs', 'attributes', 'races', 'unique', 'custom'];

function localParts(date, zone = ZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}
function localDate(date, zone = ZONE) {
  const p = localParts(date, zone);
  return p.year + '-' + p.month + '-' + p.day;
}
function shiftDay(day, amount) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
}
function wallTime(day, time, zone = ZONE) {
  const target = Date.parse(day + 'T' + time + ':00Z');
  if (!Number.isFinite(target)) throw new RangeError('Data ou horário inválido.');
  let value = target;
  for (let i = 0; i < 4; i++) {
    const p = localParts(new Date(value), zone);
    const observed = Date.parse(p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':00Z');
    const delta = target - observed;
    if (!delta) return new Date(value);
    value += delta;
  }
  throw new RangeError('Horário inexistente no fuso configurado.');
}
function occurrences(settings, now = new Date()) {
  if (!settings?.enabled || !settings.channelId) return [];
  const zone = settings.timezone || ZONE;
  const today = localDate(now, zone);
  const result = [];
  for (const day of [shiftDay(today, -1), today]) {
    if (day < (settings.startDate || '2026-12-18')) continue;
    if (!(settings.weekdays || [0, 1, 2, 3, 4, 5, 6]).includes(new Date(day + 'T12:00:00Z').getUTCDay())) continue;
    for (const time of [...new Set(settings.times || ['12:00'])]) {
      const startsAt = wallTime(day, time, zone);
      let endsAt = wallTime(day, settings.closeTime || '22:00', zone);
      if (endsAt <= startsAt) endsAt = wallTime(shiftDay(day, 1), settings.closeTime || '22:00', zone);
      if (settings.durationMinutes > 0) endsAt = new Date(startsAt.getTime() + settings.durationMinutes * 60000);
      if (startsAt <= now && now < endsAt) result.push({ day, time, startsAt, endsAt });
    }
  }
  return result;
}
function entriesForRoles(roleIds, eligibility = {}) {
  const roles = new Set(roleIds);
  if (!(eligibility.requiredRoleIds || []).every((id) => roles.has(id))) return 0;
  const benefits = (eligibility.roleEntries || []).filter((r) => roles.has(r.roleId)).map((r) => r.entries);
  return eligibility.cumulative ? Math.max(1, benefits.reduce((a, n) => a + n, 0)) : Math.max(1, ...benefits);
}
function weightedWinners(entries, count, excluded = [], random = randomInt) {
  const omit = new Set(excluded);
  const pool = [...new Map(entries.filter((e) => e.weight > 0 && !omit.has(e.userId)).map((e) => [e.userId, e])).values()];
  const winners = [];
  while (pool.length && winners.length < count) {
    const total = pool.reduce((sum, e) => sum + e.weight, 0);
    let ticket = random(0, total);
    const index = pool.findIndex((e) => (ticket -= e.weight) < 0);
    winners.push(pool.splice(index, 1)[0].userId);
  }
  return winners;
}
function selectReward(rewards, random = randomInt) {
  const pool = rewards.filter((r) => r.enabled && r.weight > 0);
  if (!pool.length) return null;
  let ticket = random(0, pool.reduce((sum, r) => sum + r.weight, 0));
  const r = pool.find((item) => (ticket -= item.weight) < 0);
  return { key: r.key, name: r.name, type: r.type, resourceId: r.resourceId || '', delivery: r.delivery, quantity: random(r.min, r.max + 1), winners: r.winners };
}
function validateReward(r) {
  if (!r || typeof r.key !== 'string' || typeof r.name !== 'string' || !r.name.trim() || r.name.length > 120 || typeof r.type !== 'string' || !r.type || r.type.length > 48 || !['automatic', 'manual'].includes(r.delivery)) throw new RangeError('Recompensa inválida.');
  for (const n of [r.min, r.max, r.weight, r.winners]) if (!Number.isSafeInteger(n) || n < 1 || n > 1000000) throw new RangeError('Quantidades e peso devem ser inteiros positivos até 1.000.000.');
  if (r.max < r.min || r.winners > 25) throw new RangeError('Intervalo ou número de vencedores inválido.');
  if (r.delivery === 'automatic' && !AUTO_TYPES.includes(r.type)) throw new RangeError('Este tipo exige entrega manual.');
  if (r.type === 'orbs' && !ORB_TYPES.includes(r.resourceId)) throw new RangeError('Tipo de Orbe inválido.');
  return r;
}
function nonce(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }
function giveawayPayload(g, { disabled = false, status = '' } = {}) {
  const weights = g.entryWeights || {};
  const total = (g.entrants || []).reduce((n, id) => n + (weights[id] || 1), 0);
  const reward = g.reward ? g.reward.quantity + ' × ' + g.reward.name : g.prize;
  const lines = ['# ' + (g.title || 'Sorteio'), g.description || 'Clique em Participar para concorrer.',
    '**Recompensa** · ' + reward, '**Vencedores** · ' + g.winnerCount,
    '**Participantes** · ' + (g.entrants || []).length + '  |  **Entradas** · ' + total,
    '**Encerramento** · <t:' + Math.floor(new Date(g.endsAt).getTime() / 1000) + ':F>'];
  if (status) lines.push('**Status** · ' + status);
  if (g.status === 'ended') lines.push('**Vencedores sorteados** · ' + ((g.winners || []).map((id) => '<@' + id + '>').join(', ') || 'Nenhum participante elegível.'));
  const id = String(g._id || g.messageId);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('giveaway:join:' + id).setLabel('Participar').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId('giveaway:leave:' + id).setLabel('Cancelar participação').setStyle(ButtonStyle.Secondary).setDisabled(disabled),
  );
  return { components: [createContainer(lines.join('\n\n'), [row], config.visual.orbs, { divider: false, header: false })], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}
function snapshotEligibility(settings) {
  return { requiredRoleIds: [...(settings?.requiredRoleIds || ['1513947262999335085'])], roleEntries: (settings?.roleEntries || []).map((r) => ({ roleId: r.roleId, entries: r.entries })), cumulative: !!settings?.cumulative };
}
async function memberRoles(client, guildId, userId) {
  const guild = await client.guilds.fetch(guildId);
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    return [...member.roles.cache.keys()];
  } catch (error) {
    if (error.code === 10007) return null;
    throw error;
  }
}
async function publishDraft(client, draft) {
  const channel = await client.channels.fetch(draft.channelId);
  if (!channel?.isTextBased?.()) throw new Error('Canal de sorteios indisponível.');
  const customId = 'giveaway:join:' + draft._id;
  // Recover a message sent before the database acknowledged its ID.
  let before;
  let found;
  for (;;) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    found = batch.find((m) => m.author.id === client.user.id && JSON.stringify(m.components.map((c) => c.toJSON())).includes(customId));
    const oldest = batch.last();
    if (found || batch.size < 100 || oldest.createdTimestamp < new Date(draft.createdAt).getTime()) break;
    before = oldest.id;
  }
  const message = found || await channel.send({ ...giveawayPayload(draft), nonce: nonce(draft._id), enforceNonce: true });
  await Giveaway.updateOne({ _id: draft._id, status: 'publishing' }, { $set: { messageId: message.id, status: 'active', publishLeaseUntil: null } });
}
async function scheduleGiveaways(client, now = new Date()) {
  const cfg = await GuildConfig.findById(config.guildId).lean();
  const settings = cfg?.giveaways?.auto;
  if (cfg?.giveaways?.enabled === false || !settings?.enabled) return;
  for (const occurrence of occurrences(settings, now)) {
    const key = [config.guildId, occurrence.day, occurrence.time].join(':');
    if (await Giveaway.exists({ occurrenceKey: key })) continue;
    const rewards = (settings.rewards || []).filter((r) => { try { validateReward(r); return true; } catch { return false; } });
    const reward = selectReward(rewards);
    if (!reward || (reward.delivery === 'manual' && !cfg.giveaways.logChannelId)) continue;
    try {
      await Giveaway.create({ guildId: config.guildId, channelId: settings.channelId, messageId: 'pending:' + nonce(key), hostId: client.user.id,
        prize: reward.name, winnerCount: reward.winners, endsAt: occurrence.endsAt, scheduledAt: occurrence.startsAt,
        occurrenceKey: key, status: 'publishing', reward: { ...reward, logChannelId: cfg.giveaways.logChannelId }, title: settings.title,
        description: settings.message, eligibility: snapshotEligibility(settings) });
    } catch (error) { if (error.code !== 11000) throw error; }
  }
}
async function processPublications(client, now = new Date()) {
  for (let i = 0; i < 20; i++) {
    const draft = await Giveaway.findOneAndUpdate({ status: 'publishing', endsAt: { $gt: now }, $or: [{ publishLeaseUntil: null }, { publishLeaseUntil: { $lte: now } }] },
      { $set: { publishLeaseUntil: new Date(now.getTime() + 60000) } }, { returnDocument: 'after' }).lean();
    if (!draft) break;
    try { await publishDraft(client, draft); } catch (error) { require('../logger').warn('Falha ao publicar sorteio (' + error.name + ').'); }
  }
  await Giveaway.updateMany({ status: 'publishing', endsAt: { $lte: now } }, { $set: { status: 'cancelled', endedAt: now } });
}

async function closeGiveaway(client, giveaway, { reroll = false } = {}) {
  if (reroll && giveaway.reward) throw new RangeError('Sorteios com entrega de prêmio não podem ser ressorteados após o encerramento.');
  if (!reroll && giveaway.status !== 'ending') {
    giveaway = await Giveaway.findOneAndUpdate({ _id: giveaway._id, status: 'active' },
      { $set: { status: 'ending', endingLeaseUntil: new Date(Date.now() + 60000) } }, { returnDocument: 'after' }).lean();
    if (!giveaway) return;
  }
  const entries = [];
  for (const userId of new Set(giveaway.entrants || [])) {
    let weight = giveaway.entryWeights?.[userId] || 1;
    if (giveaway.eligibility || giveaway.requiredRoleId) {
      const roles = await memberRoles(client, giveaway.guildId, userId);
      if (!roles) continue;
      if (giveaway.requiredRoleId && !roles.includes(giveaway.requiredRoleId)) continue;
      if (giveaway.eligibility) {
        const current = entriesForRoles(roles, giveaway.eligibility);
        if (!current) continue;
        // Entries are fixed at participation, while eligibility is checked at closing.
      }
    }
    entries.push({ userId, weight });
  }
  const winners = weightedWinners(entries, giveaway.winnerCount, reroll ? giveaway.winners : []);
  const filter = reroll ? { _id: giveaway._id, status: 'ended', rerolls: giveaway.rerolls } : { _id: giveaway._id, status: 'ending' };
  const update = reroll
    ? { $set: { winners, announcementSentAt: null }, $inc: { rerolls: 1 } }
    : { $set: { status: 'ended', winners, endedAt: new Date(), announcementSentAt: null, endingLeaseUntil: null,
      deliveries: giveaway.reward ? winners.map((userId) => ({ userId, state: 'pending', dmSent: false, logSent: false })) : [] } };
  return Giveaway.findOneAndUpdate(filter, update, { returnDocument: 'after' }).lean();
}

async function announceGiveawayResult(client, giveaway) {
  if (giveaway.announcementSentAt) return;
  try {
    const channel = await client.channels.fetch(giveaway.channelId);
    const message = await channel?.messages?.fetch(giveaway.messageId);
    if (!message) return;
    await message.edit({ ...giveawayPayload(giveaway, { disabled: true, status: 'encerrado' }), content: null, embeds: [] });
    await Giveaway.updateOne({ _id: giveaway._id, announcementSentAt: null }, { $set: { announcementSentAt: new Date() } });
  } catch { /* Retry on the next scheduler tick. */ }
}

async function deliverRewards(client, giveaway) {
  const reward = giveaway.reward;
  if (!reward) return;
  for (const delivery of giveaway.deliveries || []) {
    if (delivery.state === 'delivered') continue;
    const operationId = 'giveaway:' + giveaway._id + ':' + delivery.userId;
    const filter = { _id: giveaway._id, 'deliveries.userId': delivery.userId };
    try {
      if (reward.delivery === 'automatic') {
        if (reward.type === 'xp') await require('./xpService').grantGiveawayXp(giveaway.guildId, delivery.userId, reward.quantity, operationId);
        else await require('./economyService').grantGiveawayBalance({ guildId: giveaway.guildId, userId: delivery.userId,
          type: reward.type, resourceId: reward.resourceId, amount: reward.quantity, operationId });
      } else {
        const text = reward.quantity + ' × ' + reward.name;
        if (!delivery.dmSent) {
          try {
            const user = await client.users.fetch(delivery.userId);
            await user.send({ content: 'Você ganhou ' + text + ' no sorteio ' + (giveaway.title || 'da Kiryu') + '.', nonce: nonce(operationId + ':dm'), enforceNonce: true });
          } catch { /* A DM é opcional. O registro no canal continua. */ }
          await Giveaway.updateOne(filter, { $set: { 'deliveries.$.dmSent': true } });
        }
        if (!delivery.logSent) {
          const channel = await client.channels.fetch(reward.logChannelId);
          if (!channel?.isTextBased?.()) throw new Error('Canal de premiações indisponível.');
          await channel.send({ content: '<@' + delivery.userId + '> ganhou ' + text + ' no ' + (giveaway.title || 'sorteio') + '.',
            allowedMentions: { users: [delivery.userId], parse: [] }, nonce: nonce(operationId + ':log'), enforceNonce: true });
          await Giveaway.updateOne(filter, { $set: { 'deliveries.$.logSent': true } });
        }
      }
      await Giveaway.updateOne(filter, { $set: { 'deliveries.$.state': 'delivered' } });
    } catch (error) {
      require('../logger').warn('Entrega de sorteio pendente (' + error.name + ').');
    }
  }
}

async function processGiveaways(client, now = new Date()) {
  try { await scheduleGiveaways(client, now); }
  catch (error) { require('../logger').warn('Agenda de sorteios indisponível (' + error.name + ').'); }
  await processPublications(client, now);
  for (let i = 0; i < 20; i++) {
    const giveaway = await Giveaway.findOneAndUpdate({ status: 'active', endsAt: { $lte: now } },
      { $set: { status: 'ending', endingLeaseUntil: new Date(now.getTime() + 60000) } }, { sort: { endsAt: 1 }, returnDocument: 'after' }).lean();
    if (!giveaway) break;
    await closeGiveaway(client, giveaway);
  }
  for (let i = 0; i < 20; i++) {
    const giveaway = await Giveaway.findOneAndUpdate({ status: 'ending', $or: [{ endingLeaseUntil: null }, { endingLeaseUntil: { $lte: now } }] },
      { $set: { endingLeaseUntil: new Date(now.getTime() + 60000) } }, { sort: { endsAt: 1 }, returnDocument: 'after' }).lean();
    if (!giveaway) break;
    await closeGiveaway(client, giveaway);
  }
  for (const giveaway of await Giveaway.find({ status: 'ended', announcementSentAt: null }).limit(20).lean()) await announceGiveawayResult(client, giveaway);
  for (const giveaway of await Giveaway.find({ status: 'ended', deliveries: { $elemMatch: { state: 'pending' } } }).limit(20).lean()) await deliverRewards(client, giveaway);
}

module.exports = { ZONE, AUTO_TYPES, TEMPLATE_TYPES, localDate, wallTime, occurrences, entriesForRoles, weightedWinners,
  selectReward, validateReward, nonce, giveawayPayload, snapshotEligibility, memberRoles, scheduleGiveaways,
  processPublications, publishDraft, closeGiveaway, processGiveaways, deliverRewards };
