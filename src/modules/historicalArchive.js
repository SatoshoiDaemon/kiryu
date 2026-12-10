const path = require('node:path');
const config = require('../config');
const logger = require('../logger');
const { LocalArchiveStore } = require('./historicalArchiveStore');
const { HistoricalArchiveSync, blobErrorCode } = require('./historicalArchiveSync');
const { HistoricalAcquisitionCollector } = require('./historicalAcquisition');

function isoTimestamp(value, fallback = Date.now()) {
  const timestamp = value instanceof Date ? value.getTime() : value === null || value === undefined ? Number(fallback) : new Date(value).getTime();
  return new Date(Number.isFinite(timestamp) ? timestamp : Number(fallback)).toISOString();
}

function channelContext(channel) {
  if (!channel) return { channelId: null, channelName: null, categoryId: null, categoryName: null };
  const parent = channel.parent || null;
  const category = channel.type === 4
    ? channel
    : parent?.type === 4
      ? parent
      : parent?.parent?.type === 4
        ? parent.parent
        : null;
  return {
    channelId: channel.id === undefined ? null : String(channel.id),
    channelName: channel.name || null,
    categoryId: category?.id === undefined ? null : String(category.id),
    categoryName: category?.name || null,
  };
}

function userName(user) {
  return user?.username || user?.tag || null;
}

function userGlobalName(user) {
  return user?.globalName || null;
}

function dateOrNull(value) {
  if (!value) return null;
  const timestamp = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : new Date(value).getTime();
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function listRoleIds(member) {
  const roles = member?.roles?.cache;
  if (!roles) return [];
  return [...roles.keys()].map(String).sort();
}

function createMessageRecord(message, observedAt) {
  const author = message.author || message.member?.user;
  const channel = channelContext(message.channel);
  const attachmentCount = Number.isInteger(message.attachments?.size)
    ? message.attachments.size
    : Array.isArray(message.attachments) ? message.attachments.length : 0;
  return {
    timestamp_utc: isoTimestamp(message.createdTimestamp, observedAt),
    message_id: String(message.id),
    author_id: author?.id === undefined ? null : String(author.id),
    author_name: userName(author),
    author_global_name: userGlobalName(author),
    channel_id: channel.channelId,
    channel_name: channel.channelName,
    category_id: channel.categoryId,
    category_name: channel.categoryName,
    author_is_bot: typeof author?.bot === 'boolean' ? author.bot : null,
    reply_to_message_id: message.reference?.messageId === undefined ? null : String(message.reference.messageId),
    attachment_count: attachmentCount,
  };
}

function attachmentReference(attachment) {
  return {
    id: attachment.id === undefined ? null : String(attachment.id),
    filename: attachment.name || null,
    description: attachment.description || null,
    content_type: attachment.contentType || null,
    size: Number.isFinite(attachment.size) ? attachment.size : null,
    url: attachment.url || null,
    proxy_url: attachment.proxyURL || null,
    ephemeral: typeof attachment.ephemeral === 'boolean' ? attachment.ephemeral : null,
  };
}

function createAnnouncementRecord(message, observedAt) {
  const author = message.author || message.member?.user;
  const channel = channelContext(message.channel);
  const attachments = message.attachments?.values
    ? [...message.attachments.values()].map(attachmentReference)
    : Array.isArray(message.attachments) ? message.attachments.map(attachmentReference) : [];
  return {
    timestamp_utc: isoTimestamp(message.createdTimestamp, observedAt),
    message_id: String(message.id),
    author_id: author?.id === undefined ? null : String(author.id),
    author_name: userName(author),
    author_global_name: userGlobalName(author),
    channel_id: channel.channelId,
    channel_name: channel.channelName,
    content: message.content || '',
    attachments_json: attachments,
    reply_to_message_id: message.reference?.messageId === undefined ? null : String(message.reference.messageId),
  };
}

function memberRecord(member, observedAt) {
  const user = member.user || member;
  return {
    timestamp_utc: isoTimestamp(observedAt),
    member_id: String(user.id),
    member_name: userName(user),
    member_global_name: userGlobalName(user),
    nickname: member.nickname || null,
    account_created_at_utc: dateOrNull(user.createdAt ?? user.createdTimestamp),
    is_bot: typeof user.bot === 'boolean' ? user.bot : null,
    joined_at_utc: dateOrNull(member.joinedAt ?? member.joinedTimestamp),
    role_ids_json: listRoleIds(member),
    pending: typeof member.pending === 'boolean' ? member.pending : null,
  };
}

function channelSnapshot(channel) {
  const overwrites = channel.permissionOverwrites?.cache
    ? [...channel.permissionOverwrites.cache.values()].map((overwrite) => ({
      id: String(overwrite.id),
      type: overwrite.type,
      allow: overwrite.allow?.bitfield?.toString() || '0',
      deny: overwrite.deny?.bitfield?.toString() || '0',
    })).sort((a, b) => a.id.localeCompare(b.id))
    : [];
  return {
    id: String(channel.id),
    name: channel.name || null,
    type: Number.isInteger(channel.type) ? channel.type : null,
    parent_id: channel.parentId === undefined ? null : channel.parentId === null ? null : String(channel.parentId),
    parent_name: channel.parent?.name || null,
    position: Number.isFinite(channel.position) ? channel.position : null,
    topic: channel.topic || null,
    nsfw: typeof channel.nsfw === 'boolean' ? channel.nsfw : null,
    bitrate: Number.isFinite(channel.bitrate) ? channel.bitrate : null,
    user_limit: Number.isFinite(channel.userLimit) ? channel.userLimit : null,
    rate_limit_per_user: Number.isFinite(channel.rateLimitPerUser) ? channel.rateLimitPerUser : null,
    default_auto_archive_duration: Number.isFinite(channel.defaultAutoArchiveDuration) ? channel.defaultAutoArchiveDuration : null,
    permission_overwrites: overwrites,
  };
}

function createServerRecord(guild, observedAt) {
  const members = guild.members?.cache ? [...guild.members.cache.values()] : [];
  const botCount = members.filter((member) => member.user?.bot === true).length;
  const memberCount = Number.isFinite(guild.memberCount) ? guild.memberCount : null;
  const metadata = {
    features: [...(guild.features || [])].sort(),
    description: guild.description || null,
    preferred_locale: guild.preferredLocale || null,
    verification_level: guild.verificationLevel ?? null,
    explicit_content_filter: guild.explicitContentFilter ?? null,
    default_message_notifications: guild.defaultMessageNotifications ?? null,
    nsfw_level: guild.nsfwLevel ?? null,
    mfa_level: guild.mfaLevel ?? null,
    system_channel_id: guild.systemChannelId ? String(guild.systemChannelId) : null,
    rules_channel_id: guild.rulesChannelId ? String(guild.rulesChannelId) : null,
    public_updates_channel_id: guild.publicUpdatesChannelId ? String(guild.publicUpdatesChannelId) : null,
    safety_alerts_channel_id: guild.safetyAlertsChannelId ? String(guild.safetyAlertsChannelId) : null,
    afk_channel_id: guild.afkChannelId ? String(guild.afkChannelId) : null,
    afk_timeout: guild.afkTimeout ?? null,
    premium_progress_bar_enabled: guild.premiumProgressBarEnabled ?? null,
    icon: guild.icon || null,
    banner: guild.banner || null,
  };
  return {
    timestamp_utc: isoTimestamp(observedAt),
    server_name: guild.name || null,
    member_count: memberCount,
    bot_count: botCount,
    bot_count_complete: memberCount === null ? false : members.length >= memberCount,
    channel_count: guild.channels?.cache?.size ?? null,
    role_count: guild.roles?.cache?.size ?? null,
    boost_count: guild.premiumSubscriptionCount ?? null,
    boost_level: guild.premiumTier ?? null,
    owner_id: guild.ownerId ? String(guild.ownerId) : null,
    preferred_locale: guild.preferredLocale || null,
    verification_level: guild.verificationLevel ?? null,
    vanity_url_code: guild.vanityURLCode || null,
    description: guild.description || null,
    metadata_json: metadata,
  };
}

function roleEntries(member) {
  const collection = member?.roles?.cache;
  return collection?.values ? [...collection.values()] : [];
}

function cleanDetails(value) {
  const details = {};
  if (value && value.code !== undefined) details.code = value.code;
  if (value && value.reason) details.reason = String(value.reason).slice(0, 300);
  return details;
}

class HistoricalArchiveCollector {
  constructor({ client, guildId, rootDir, announcementChannelIds = [], store, sync, settings = {}, now = () => Date.now(), logger: log = logger } = {}) {
    if (!client) throw new TypeError('client é obrigatório para coletar dados do Discord.');
    if (!guildId) throw new TypeError('guildId é obrigatório para isolar o arquivo histórico.');
    this.client = client;
    this.guildId = String(guildId);
    this.announcementChannelIds = new Set(announcementChannelIds.map(String));
    this.settings = {
      enabled: settings.enabled !== false,
      syncIntervalMs: Math.max(30_000, Number(settings.syncIntervalMs) || 300_000),
      serverSnapshotIntervalMs: Math.max(60_000, Number(settings.serverSnapshotIntervalMs) || 900_000),
      heartbeatIntervalMs: Math.max(15_000, Number(settings.heartbeatIntervalMs) || 60_000),
    };
    this.now = now;
    this.logger = log;
    this.store = store || new LocalArchiveStore({ rootDir: rootDir || path.join(process.cwd(), 'data', 'archive') });
    this.syncService = sync || new HistoricalArchiveSync({ store: this.store, logger: log });
    this.acquisition = new HistoricalAcquisitionCollector({
      store: this.store,
      client,
      guildId: this.guildId,
      now,
      logger: log,
      snapshotIntervalMs: settings.inviteSnapshotIntervalMs || settings.serverSnapshotIntervalMs,
      joinDebounceMs: settings.inviteJoinDebounceMs,
      minimumInviteReadIntervalMs: settings.inviteReadMinimumIntervalMs,
    });
    this.timers = [];
    this.shardListeners = [];
    this.tickPromise = null;
    this.started = false;
    this.warnedNoBlobKey = false;
  }

  timestamp() { return new Date(this.now()).toISOString(); }

  async record(dataset, row, key) {
    if (!this.settings.enabled) return false;
    return this.store.append(this.guildId, dataset, row, key);
  }

  async recordMessage(message) {
    const guildId = message.guildId || message.guild?.id;
    if (!guildId || String(guildId) !== this.guildId) return false;
    const row = createMessageRecord(message, this.now());
    const result = await this.record('messages', row, 'message:' + String(message.id));
    if (this.announcementChannelIds.has(String(message.channelId || message.channel?.id))) {
      const announcement = createAnnouncementRecord(message, this.now());
      await this.record('announcements', announcement, 'announcement:' + String(message.id));
    }
    await this.acquisition.recordFirstMessage(message, row);
    return result;
  }

  async recordMemberJoin(member) {
    if (String(member.guild?.id || member.guildId || '') !== this.guildId) return false;
    const row = memberRecord(member, this.now());
    return this.acquisition.recordMemberJoin(member, row, row.timestamp_utc);
  }

  async recordMemberLeave(member) {
    if (String(member.guild?.id || member.guildId || '') !== this.guildId) return false;
    const row = memberRecord(member, this.now());
    return this.acquisition.recordMemberLeave(member, row, row.timestamp_utc);
  }

  async recordInviteCreate(invite) { return this.acquisition.recordInviteCreate(invite); }

  async recordInviteDelete(invite) { return this.acquisition.recordInviteDelete(invite); }

  async recordReaction(reaction, user, action) {
    const message = reaction.message;
    const guildId = message?.guildId || message?.guild?.id;
    if (!guildId || String(guildId) !== this.guildId) return false;
    const cachedChannel = message.channel || this.client.channels?.cache?.get(message.channelId);
    const channel = channelContext(cachedChannel);
    const channelId = channel.channelId || (message.channelId === undefined ? null : String(message.channelId));
    const emoji = reaction.emoji || {};
    const timestamp = this.timestamp();
    const row = {
      timestamp_utc: timestamp,
      action,
      message_id: message.id === undefined ? null : String(message.id),
      channel_id: channelId,
      channel_name: channel.channelName,
      user_id: user?.id === undefined ? null : String(user.id),
      user_name: userName(user),
      is_bot: typeof user?.bot === 'boolean' ? user.bot : null,
      emoji_id: emoji.id === undefined || emoji.id === null ? null : String(emoji.id),
      emoji_name: emoji.name || null,
      emoji_animated: typeof emoji.animated === 'boolean' ? emoji.animated : null,
      emoji_identifier: emoji.identifier || (emoji.id ? String(emoji.name || '') + ':' + String(emoji.id) : emoji.name || null),
    };
    return this.record('reactions', row, ['reaction', action, row.message_id, row.user_id, row.emoji_identifier, timestamp].join(':'));
  }

  async recordVoiceState(oldState, newState) {
    const member = newState.member || oldState.member;
    if (!member || String(member.guild?.id || member.guildId || '') !== this.guildId) return false;
    const oldChannel = oldState.channel || oldState.channelId && this.client.channels.cache.get(oldState.channelId);
    const newChannel = newState.channel || newState.channelId && this.client.channels.cache.get(newState.channelId);
    const oldChannelId = oldState.channelId === undefined || oldState.channelId === null ? null : String(oldState.channelId);
    const newChannelId = newState.channelId === undefined || newState.channelId === null ? null : String(newState.channelId);
    const action = !oldChannelId && newChannelId ? 'join' : oldChannelId && !newChannelId ? 'leave' : oldChannelId !== newChannelId ? 'move' : 'state_update';
    const timestamp = this.timestamp();
    const user = member.user;
    const row = {
      timestamp_utc: timestamp,
      action,
      member_id: user?.id === undefined ? null : String(user.id),
      member_name: userName(user),
      is_bot: typeof user?.bot === 'boolean' ? user.bot : null,
      old_channel_id: oldChannelId,
      old_channel_name: oldChannel?.name || null,
      new_channel_id: newChannelId,
      new_channel_name: newChannel?.name || null,
      self_mute: typeof newState.selfMute === 'boolean' ? newState.selfMute : null,
      self_deaf: typeof newState.selfDeaf === 'boolean' ? newState.selfDeaf : null,
      self_video: typeof newState.selfVideo === 'boolean' ? newState.selfVideo : null,
      streaming: typeof newState.streaming === 'boolean' ? newState.streaming : null,
    };
    return this.record('voice', row, ['voice', row.member_id, action, oldChannelId, newChannelId, timestamp].join(':'));
  }

  async recordMemberRoles(oldMember, newMember) {
    if (String(newMember.guild?.id || newMember.guildId || '') !== this.guildId) return false;
    const oldRoles = new Map(roleEntries(oldMember).map((role) => [String(role.id), role]));
    const newRoles = new Map(roleEntries(newMember).map((role) => [String(role.id), role]));
    const member = newMember.user || oldMember.user;
    const timestamp = this.timestamp();
    const changes = [];
    for (const [roleId, role] of newRoles) if (!oldRoles.has(roleId)) changes.push({ action: 'added', roleId, role });
    for (const [roleId, role] of oldRoles) if (!newRoles.has(roleId)) changes.push({ action: 'removed', roleId, role });
    for (const change of changes) {
      await this.record('roles', {
        timestamp_utc: timestamp,
        action: change.action,
        member_id: member?.id === undefined ? null : String(member.id),
        member_name: userName(member),
        is_bot: typeof member?.bot === 'boolean' ? member.bot : null,
        role_id: change.roleId,
        role_name: change.role.name || null,
      }, ['role', change.action, member?.id, change.roleId, timestamp].join(':'));
    }
    return changes.length > 0;
  }

  async recordChannel(action, before, after) {
    const channel = after || before;
    const guildId = channel?.guildId || channel?.guild?.id;
    if (!guildId || String(guildId) !== this.guildId) return false;
    const timestamp = this.timestamp();
    const beforeData = before ? channelSnapshot(before) : null;
    const afterData = after ? channelSnapshot(after) : null;
    const row = {
      timestamp_utc: timestamp,
      action,
      channel_id: String(channel.id),
      channel_name: (after || before).name || null,
      channel_type: Number.isInteger((after || before).type) ? (after || before).type : null,
      before_json: beforeData,
      after_json: afterData,
    };
    return this.record('channels', row, ['channel', action, row.channel_id, timestamp].join(':'));
  }

  async recordUptime(event, shardId = null, details = {}, previousHeartbeat = null) {
    const timestamp = this.timestamp();
    return this.record('uptime', {
      timestamp_utc: timestamp,
      event,
      shard_id: shardId === null || shardId === undefined ? null : String(shardId),
      previous_heartbeat_utc: previousHeartbeat,
      details_json: cleanDetails(details),
    }, ['uptime', event, shardId, timestamp].join(':'));
  }

  async recordServerSnapshot() {
    const guild = this.client.guilds?.cache?.get(this.guildId);
    if (!guild) return false;
    const row = createServerRecord(guild, this.now());
    return this.record('server', row, 'server-snapshot:' + row.timestamp_utc);
  }

  async safeSync() {
    try {
      const result = await this.syncService.sync();
      await this.store.pruneSyncedBefore(this.timestamp().slice(0, 10));
      if (result?.pending && !process.env.SQUARECLOUD_API_KEY && !this.warnedNoBlobKey) {
        this.warnedNoBlobKey = true;
        this.logger.warn('Coleta histórica local ativa; configure SQUARECLOUD_API_KEY para enviar os arquivos privados ao Blob.');
      }
      return result;
    } catch (error) {
      if (blobErrorCode(error) === 'BLOB_NOT_CONFIGURED') {
        if (!this.warnedNoBlobKey) {
          this.warnedNoBlobKey = true;
          this.logger.warn('Coleta histórica local ativa; configure SQUARECLOUD_API_KEY para enviar os arquivos privados ao Blob.');
        }
        return { uploaded: 0, pending: true };
      }
      this.logger.warn('O arquivo histórico continua salvo localmente; a sincronização será repetida (' + blobErrorCode(error) + ').');
      return { uploaded: 0, pending: true };
    }
  }

  addShardListener(event, listener) {
    this.client.on(event, listener);
    this.shardListeners.push([event, listener]);
  }

  async heartbeat() {
    const timestamp = this.timestamp();
    await this.store.setRuntimeState({ cleanShutdown: false, lastHeartbeatUtc: timestamp });
  }

  async tick() {
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = (async () => {
      const now = this.now();
      if (now - this.lastServerSnapshotAt >= this.settings.serverSnapshotIntervalMs) {
        await this.recordServerSnapshot();
        this.lastServerSnapshotAt = now;
      }
      await this.acquisition.tick().catch((error) => {
        this.logger.warn('A observação de convites falhou; os demais dados históricos continuam sendo sincronizados (' + blobErrorCode(error) + ').');
      });
      return this.safeSync();
    })().finally(() => { this.tickPromise = null; });
    return this.tickPromise;
  }

  async start() {
    if (this.started) return this;
    if (!this.settings.enabled) return this;
    this.started = true;
    await this.store.init();
    this.addShardListener('shardDisconnect', (closeEvent, shardId) => {
      this.acquisition.markObservationGap('gateway_disconnected', { shard_id: shardId, code: closeEvent?.code ?? null }).catch(() => {});
      this.recordUptime('gateway_disconnected', shardId, cleanDetails(closeEvent)).catch(() => {});
    });
    this.addShardListener('shardReconnecting', (shardId) => {
      this.recordUptime('gateway_reconnecting', shardId).catch(() => {});
    });
    this.addShardListener('shardReady', (shardId, unavailableGuilds) => {
      this.acquisition.markObservationGap('gateway_reidentified', { shard_id: shardId })
        .then(() => this.acquisition.reconnectAfterGap('gateway_reidentified_baseline'))
        .catch(() => {});
      this.recordUptime('gateway_reconnected', shardId, {
        mode: 'identify',
        unavailable_guild_count: unavailableGuilds?.size ?? null,
      }).catch(() => {});
    });
    this.addShardListener('shardResume', (shardId, replayedEvents) => {
      this.recordUptime('gateway_reconnected', shardId, { replayed_events: Number.isFinite(replayedEvents) ? replayedEvents : null }).catch(() => {});
      this.acquisition.reconnectAfterGap('gateway_resume_baseline').catch(() => {});
    });
    await this.acquisition.begin().catch((error) => {
      this.logger.warn('O estado de aquisição não foi restaurado; o arquivo histórico do servidor seguirá ativo (' + blobErrorCode(error) + ').');
    });
    const previous = await this.store.getRuntimeState();
    const now = this.now();
    const nowUtc = this.timestamp();
    if (!previous.cleanShutdown && previous.lastHeartbeatUtc) {
      const previousAt = new Date(previous.lastHeartbeatUtc).getTime();
      const durationMs = Number.isFinite(previousAt) ? Math.max(0, now - previousAt) : null;
      await this.recordUptime('process_interruption_detected', null, { duration_ms: durationMs }, previous.lastHeartbeatUtc);
    }
    await this.store.setRuntimeState({ cleanShutdown: false, lastHeartbeatUtc: nowUtc, lastStartedUtc: nowUtc });
    await this.recordUptime('startup', null, { runtime: process.version });
    await this.recordUptime('gateway_connected', null, { cached_guild_count: this.client.guilds?.cache?.size ?? null });
    await this.recordServerSnapshot();
    this.lastServerSnapshotAt = now;

    this.timers.push(setInterval(() => { this.heartbeat().catch(() => {}); }, this.settings.heartbeatIntervalMs));
    this.timers.push(setInterval(() => { this.tick().catch(() => {}); }, this.settings.syncIntervalMs));
    for (const timer of this.timers) timer.unref?.();
    this.safeSync().catch(() => {});
    return this;
  }

  async stop(reason = 'process_shutdown') {
    if (!this.started) return;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    for (const [event, listener] of this.shardListeners) this.client.off(event, listener);
    this.shardListeners = [];
    await this.acquisition.stop().catch((error) => {
      this.logger.warn('A aquisição não concluiu sua sincronização final (' + blobErrorCode(error) + ').');
    });
    await this.recordUptime(reason, null, {});
    await this.store.setRuntimeState({ cleanShutdown: true, lastHeartbeatUtc: this.timestamp(), lastShutdownUtc: this.timestamp() });
    await Promise.all([...this.store.fileQueues.values()]);
    await this.safeSync();
    this.started = false;
  }
}

let activeCollector = null;

async function startHistoricalArchive(client) {
  if (!config.historicalArchive?.enabled || !config.guildId) return null;
  if (activeCollector?.started) return activeCollector;
  const collector = new HistoricalArchiveCollector({
    client,
    guildId: config.guildId,
    rootDir: config.historicalArchive.rootDir,
    announcementChannelIds: config.historicalArchive.announcementChannelIds,
    settings: config.historicalArchive,
    logger,
  });
  activeCollector = collector;
  try { return await collector.start(); }
  catch (error) {
    activeCollector = null;
    collector.started = false;
    for (const timer of collector.timers) clearInterval(timer);
    for (const [event, listener] of collector.shardListeners) client.off(event, listener);
    logger.error('A coleta histórica não pôde iniciar (' + blobErrorCode(error) + ').');
    return null;
  }
}

async function stopHistoricalArchive(reason = 'process_shutdown') {
  const collector = activeCollector;
  activeCollector = null;
  if (collector) await collector.stop(reason).catch((error) => logger.warn('A coleta histórica local não concluiu o encerramento (' + blobErrorCode(error) + ').'));
}

function recordHistorical(method, ...args) {
  const collector = activeCollector;
  if (!collector || !collector.started) return;
  Promise.resolve().then(() => collector[method](...args)).catch((error) => {
    logger.warn('Um registro histórico não pôde ser gravado localmente (' + blobErrorCode(error) + ').');
  });
}

module.exports = {
  HistoricalArchiveCollector,
  startHistoricalArchive,
  stopHistoricalArchive,
  recordHistorical,
  isoTimestamp,
  channelContext,
  createMessageRecord,
  createAnnouncementRecord,
  memberRecord,
  channelSnapshot,
  createServerRecord,
};
