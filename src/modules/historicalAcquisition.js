const crypto = require('node:crypto');
const { PermissionFlagsBits } = require('discord.js');
const { blobErrorCode } = require('./historicalArchiveSync');

const DEFAULT_OPERATIONAL_STATE = Object.freeze({
  inviteBaselineValid: false,
  vanityBaselineValid: false,
  invites: {},
  vanity: null,
  deletedInviteCandidates: [],
  observationGaps: [],
  memberStays: {},
  pendingJoins: {},
});

function timestamp(value) {
  const date = value instanceof Date ? value : value === undefined || value === null ? new Date() : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function timestampOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function deterministicJoinId(guildId, memberId, joinedAt, observedAt) {
  const identityTime = joinedAt || observedAt;
  return 'join_' + crypto.createHash('sha256')
    .update([String(guildId), String(memberId), String(identityTime)].join(':'))
    .digest('hex')
    .slice(0, 32);
}

function serializeInvite(invite) {
  const inviter = invite?.inviter || null;
  const channel = invite?.channel || null;
  return {
    code: invite?.code === undefined || invite.code === null ? null : String(invite.code),
    creator_id: inviter?.id === undefined || inviter.id === null ? null : String(inviter.id),
    creator_name: inviter?.username || inviter?.tag || null,
    channel_id: channel?.id === undefined || channel.id === null ? null : String(channel.id),
    channel_name: channel?.name || null,
    created_at_utc: timestampOrNull(invite?.createdAt ?? invite?.createdTimestamp),
    expires_at_utc: timestampOrNull(invite?.expiresAt),
    max_uses: Number.isFinite(invite?.maxUses) ? invite.maxUses : Number.isFinite(invite?.max_uses) ? invite.max_uses : null,
    uses: Number.isFinite(invite?.uses) ? invite.uses : null,
    temporary: typeof invite?.temporary === 'boolean' ? invite.temporary : null,
    metadata: {
      max_age: Number.isFinite(invite?.maxAge) ? invite.maxAge : null,
      target_type: invite?.targetType ?? null,
      target_user_id: invite?.targetUser?.id ? String(invite.targetUser.id) : null,
      target_application_id: invite?.targetApplication?.id ? String(invite.targetApplication.id) : null,
      scheduled_event_id: invite?.guildScheduledEvent?.id ? String(invite.guildScheduledEvent.id) : null,
    },
  };
}

function inviteSignature(invite) {
  return JSON.stringify({
    creator_id: invite.creator_id,
    creator_name: invite.creator_name,
    channel_id: invite.channel_id,
    channel_name: invite.channel_name,
    created_at_utc: invite.created_at_utc,
    expires_at_utc: invite.expires_at_utc,
    max_uses: invite.max_uses,
    temporary: invite.temporary,
    metadata: invite.metadata,
  });
}

function createInviteRow({ observedAt, eventType, source, invite, previous = null, current = null, isVanity = false, evidence = null }) {
  const item = invite || {};
  return {
    timestamp_utc: timestamp(observedAt),
    event_type: eventType,
    observation_source: source,
    invite_code: item.code || null,
    creator_id: item.creator_id || null,
    creator_name: item.creator_name || null,
    channel_id: item.channel_id || null,
    channel_name: item.channel_name || null,
    created_at_utc: item.created_at_utc || null,
    expires_at_utc: item.expires_at_utc || null,
    max_uses: item.max_uses ?? null,
    uses_before: previous?.uses ?? null,
    uses_after: current && Object.hasOwn(current, 'uses') ? current.uses : item.uses ?? null,
    temporary: item.temporary ?? null,
    is_vanity: Boolean(isVanity),
    metadata_json: item.metadata || {},
    evidence_json: evidence,
  };
}

function inviteErrorStatus(error) {
  const status = Number(error?.status || error?.httpStatus || error?.response?.status);
  return Number.isFinite(status) ? status : null;
}

function normalizeOperationalState(state) {
  return {
    ...structuredClone(DEFAULT_OPERATIONAL_STATE),
    ...(state || {}),
    invites: { ...(state?.invites || {}) },
    deletedInviteCandidates: [...(state?.deletedInviteCandidates || [])],
    observationGaps: [...(state?.observationGaps || [])],
    memberStays: { ...(state?.memberStays || {}) },
    pendingJoins: { ...(state?.pendingJoins || {}) },
  };
}

function inferInviteAttribution({ joins, deltas, deletedCandidates = [], observedAt, baselineAt, accessFailures = [] }) {
  const candidates = deltas.filter((delta) => delta.delta > 0).map((delta) => ({ ...delta, candidate_method: delta.is_vanity ? 'vanity_use_delta' : 'invite_use_delta' }));
  const blockingAccessFailures = accessFailures.filter((failure) => !['invite_metadata', 'invite_gateway_events'].includes(failure.endpoint));
  const now = new Date(observedAt).getTime();
  const joinTimes = joins.map((join) => new Date(join.enqueued_at_utc || join.row?.timestamp_utc || join.timestamp_utc || observedAt).getTime()).filter(Number.isFinite);
  const firstJoinAt = joinTimes.length ? Math.min(...joinTimes) : now;
  const lastJoinAt = joinTimes.length ? Math.max(...joinTimes) : now;
  const inJoinWindow = (deleted) => {
    const deletedAt = new Date(deleted.observed_at_utc).getTime();
    const expiresAt = deleted.invite?.expires_at_utc ? new Date(deleted.invite.expires_at_utc).getTime() : null;
    return Number.isFinite(deletedAt) && now - deletedAt <= 30_000 && deletedAt <= now
      && deletedAt >= firstJoinAt - 30_000 && deletedAt <= lastJoinAt + 30_000
      && !(expiresAt !== null && expiresAt <= now);
  };
  for (const deleted of deletedCandidates) {
    if (!inJoinWindow(deleted)) continue;
    const maxUses = deleted.invite?.max_uses;
    const previousUses = deleted.previous_uses;
    const usesAfter = deleted.uses_after;
    const explicitDelta = Number.isFinite(previousUses) && Number.isFinite(usesAfter) ? usesAfter - previousUses : null;
    const remainingUses = Number.isFinite(maxUses) && Number.isFinite(previousUses) ? maxUses - previousUses : null;
    if (explicitDelta !== null && explicitDelta <= 0 && remainingUses !== null && remainingUses <= 0) continue;
    const inferredSingleUse = explicitDelta === null && joins.length === 1 && remainingUses === 1;
    candidates.push({
      code: deleted.invite?.code || null,
      delta: explicitDelta > 0 ? explicitDelta : inferredSingleUse ? 1 : null,
      is_vanity: false,
      invite: deleted.invite,
      observed_at_utc: deleted.observed_at_utc,
      candidate_method: explicitDelta > 0 ? 'deleted_invite_use_delta' : inferredSingleUse ? 'single_remaining_use_disappearance' : 'disappeared_invite_candidate',
    });
  }

  let certainty = 'unknown';
  let sourceType = 'unknown';
  let method = 'no_unique_counter_delta';
  let selected = null;
  if (blockingAccessFailures.length > 0) {
    certainty = 'not_evaluated';
    sourceType = 'unknown';
    method = 'partial_observation_access_failure';
  } else if (candidates.length === 1 && candidates[0].delta === joins.length && joins.length > 0) {
    selected = candidates[0];
    certainty = 'inferred_unambiguous';
    sourceType = selected.is_vanity ? 'vanity' : 'invite';
    method = selected.candidate_method;
  } else if (candidates.length > 0) {
    certainty = 'ambiguous';
    sourceType = 'ambiguous';
    method = candidates.some((candidate) => candidate.candidate_method === 'disappeared_invite_candidate')
      ? 'counter_or_single_use_disappearance_candidates'
      : candidates.length > 1 ? 'multiple_counter_candidates' : 'counter_delta_does_not_match_join_count';
  }

  const evidence = {
    baseline_observed_at_utc: baselineAt || null,
    comparison_observed_at_utc: timestamp(observedAt),
    joining_member_count: joins.length,
    counter_deltas: deltas,
    candidate_codes: candidates.map((candidate) => ({
      code: candidate.code || null,
      is_vanity: Boolean(candidate.is_vanity),
      delta: candidate.delta,
      candidate_method: candidate.candidate_method,
      observed_at_utc: candidate.observed_at_utc || null,
      invite_evidence: candidate.invite || null,
    })),
    recently_disappeared_invites: deletedCandidates.filter(inJoinWindow).map((candidate) => ({
      code: candidate.invite?.code || null,
      observed_at_utc: candidate.observed_at_utc,
      previous_uses: candidate.previous_uses ?? null,
      uses_after: candidate.uses_after ?? null,
      max_uses: candidate.invite?.max_uses ?? null,
      invite_evidence: candidate.invite || null,
    })),
    access_failures: accessFailures,
  };
  return { certainty, sourceType, method, selected, evidence };
}

class HistoricalAcquisitionCollector {
  constructor({ store, client, guildId, now = () => Date.now(), logger = console, snapshotIntervalMs = 900_000, joinDebounceMs = 350, minimumInviteReadIntervalMs = 1_000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    if (!store || !client || !guildId) throw new TypeError('store, client e guildId são obrigatórios para coleta de aquisição.');
    this.store = store;
    this.client = client;
    this.guildId = String(guildId);
    this.now = now;
    this.logger = logger;
    this.snapshotIntervalMs = Math.max(60_000, Number(snapshotIntervalMs) || 900_000);
    this.joinDebounceMs = Math.max(0, Number(joinDebounceMs) || 0);
    this.minimumInviteReadIntervalMs = Math.max(0, Number(minimumInviteReadIntervalMs) || 0);
    this.sleep = sleep;
    this.stateQueue = Promise.resolve();
    this.pendingJoinIds = new Set();
    this.pendingJoinRows = new Map();
    this.joinTimer = null;
    this.joinFlushPromise = null;
    this.lastInviteReadAt = 0;
    this.lastSnapshotAt = 0;
    this.retryPermissionCheckAt = 0;
    this.gapPending = false;
  }

  isoNow() { return new Date(this.now()).toISOString(); }

  enqueue(task) {
    const result = this.stateQueue.then(task);
    this.stateQueue = result.catch(() => {});
    return result;
  }

  async getState() {
    return normalizeOperationalState(await this.store.getOperationalState(this.guildId));
  }

  async commit(records, state) {
    if (records.length) return this.store.commitOperationalRecords(this.guildId, records, state);
    return this.store.setOperationalState(this.guildId, state);
  }

  async guild() {
    return this.client.guilds?.cache?.get(this.guildId) || null;
  }

  async botPermissions(guild) {
    let member = guild.members?.me || null;
    if (!member && guild.members?.fetchMe) {
      try { member = await guild.members.fetchMe(); }
      catch (error) {
        return { member: null, manageGuild: false, viewAuditLog: false, administrator: false, error };
      }
    }
    const permissions = member?.permissions;
    const has = (permission) => Boolean(permissions?.has?.(PermissionFlagsBits[permission]));
    const administrator = has('Administrator');
    return {
      member,
      administrator,
      manageGuild: administrator || has('ManageGuild'),
      viewAuditLog: administrator || has('ViewAuditLog'),
      manageChannels: administrator || has('ManageChannels'),
      error: null,
    };
  }

  inviteEventPermissionFailures(guild, permissions) {
    if (permissions.administrator) return [];
    const channels = [...(guild.channels?.cache?.values?.() || [])].filter((channel) => !channel.isThread?.() && channel.type !== 4);
    if (!channels.length && !permissions.manageChannels) {
      return [{
        endpoint: 'invite_gateway_events',
        kind: 'permission_state_unavailable',
        reason: 'channel_cache_empty',
        required_permission: 'MANAGE_CHANNELS on every invite target channel',
      }];
    }
    const canManageChannel = (channel) => {
      try {
        const effective = channel.permissionsFor?.(permissions.member);
        if (effective?.has) return effective.has(PermissionFlagsBits.ManageChannels);
        return permissions.manageChannels;
      } catch { return false; }
    };
    const missing = channels.filter((channel) => !canManageChannel(channel)).map((channel) => String(channel.id));
    if (!missing.length && (channels.length > 0 || permissions.manageChannels)) return [];
    return [{
      endpoint: 'invite_gateway_events',
      kind: 'permission_missing',
      required_permission: 'MANAGE_CHANNELS on every invite target channel',
      affected_channel_ids: missing,
    }];
  }

  async resolveSnapshotAccess(guild) {
    const permissions = await this.botPermissions(guild);
    const canListInvites = permissions.manageGuild || permissions.viewAuditLog;
    const failures = [...this.inviteEventPermissionFailures(guild, permissions)];
    if (!permissions.member) {
      failures.push({ endpoint: 'guild_invites', kind: 'permission_state_unavailable', code: blobErrorCode(permissions.error) });
      return { permissions, canListInvites: false, canReadInviteMetadata: false, canReadVanity: false, failures };
    }
    if (!canListInvites) failures.push({ endpoint: 'guild_invites', kind: 'permission_missing', required_permission: 'MANAGE_GUILD or VIEW_AUDIT_LOG' });
    if (!permissions.manageGuild) failures.push({ endpoint: 'invite_metadata', kind: 'permission_missing', required_permission: 'MANAGE_GUILD' });
    const hasVanityFeature = Boolean(guild.vanityURLCode || guild.features?.includes?.('VANITY_URL'));
    if (hasVanityFeature && !permissions.manageGuild) failures.push({ endpoint: 'vanity_url', kind: 'permission_missing', required_permission: 'MANAGE_GUILD' });
    return {
      permissions,
      canListInvites,
      canReadInviteMetadata: permissions.manageGuild,
      canReadVanity: hasVanityFeature && permissions.manageGuild,
      hasVanityFeature,
      failures,
    };
  }

  async fetchSnapshotData(guild, { skipThrottle = false } = {}) {
    const elapsed = Date.now() - this.lastInviteReadAt;
    if (!skipThrottle && this.lastInviteReadAt && elapsed < this.minimumInviteReadIntervalMs) {
      await this.sleep(this.minimumInviteReadIntervalMs - elapsed);
    }
    this.lastInviteReadAt = Date.now();
    const access = await this.resolveSnapshotAccess(guild);
    const failures = [...access.failures];
    let invites = null;
    let vanity = null;
    let inviteFailure = null;
    let vanityFailure = null;

    if (access.canListInvites) {
      try {
        const collection = await guild.invites.fetch();
        invites = [...collection.values()].map(serializeInvite).filter((invite) => invite.code);
        if (!access.canReadInviteMetadata) {
          failures.push({ endpoint: 'invite_metadata', kind: 'permission_missing', required_permission: 'MANAGE_GUILD' });
        }
      } catch (error) {
        inviteFailure = error;
        failures.push({ endpoint: 'guild_invites', kind: inviteErrorStatus(error) === 403 ? 'permission_denied' : 'api_failure', code: blobErrorCode(error), status: inviteErrorStatus(error) });
      }
    }

    if (access.canReadVanity) {
      try {
        const result = await guild.fetchVanityData();
        vanity = result?.code ? { code: String(result.code), uses: Number.isFinite(result.uses) ? result.uses : null, metadata: {} } : null;
      } catch (error) {
        vanityFailure = error;
        failures.push({ endpoint: 'vanity_url', kind: inviteErrorStatus(error) === 403 ? 'permission_denied' : 'api_failure', code: blobErrorCode(error), status: inviteErrorStatus(error) });
      }
    } else if (!access.hasVanityFeature) {
      vanity = null;
    }

    return { invites, vanity, failures, inviteFailure, vanityFailure, access };
  }

  failureRecords(failures, observedAt, state) {
    return failures.map((failure, index) => {
      const reason = failure.kind === 'permission_missing' ? 'permission_missing'
        : failure.kind === 'permission_denied' ? 'permission_denied'
          : failure.kind === 'permission_state_unavailable' ? 'permission_state_unavailable'
            : failure.kind;
      const details = {
        endpoint: failure.endpoint,
        code: failure.code || null,
        status: failure.status || null,
        required_permission: failure.required_permission || null,
        affected_channel_ids: failure.affected_channel_ids || null,
        reason,
      };
      return [
        {
          dataset: 'invites',
          dedupeKey: ['invite-access-failure', failure.endpoint, observedAt, index].join(':'),
          row: createInviteRow({ observedAt, eventType: 'observation_failed', source: failure.kind.includes('permission') ? 'runtime_permission_check' : 'discord_api', invite: {}, evidence: details }),
        },
        {
          dataset: 'uptime',
          dedupeKey: ['uptime-invite-access-failure', failure.endpoint, observedAt, index].join(':'),
          row: { timestamp_utc: observedAt, event: 'invite_access_failure', shard_id: null, previous_heartbeat_utc: null, details_json: details },
        },
      ];
    }).flat();
  }

  async begin() {
    await this.store.recoverPendingOperations();
    await this.enqueue(async () => {
      const state = await this.getState();
      const runtime = await this.store.getRuntimeState();
      const restartGapStart = runtime.lastHeartbeatUtc || runtime.lastShutdownUtc || null;
      const restartGapEnd = this.isoNow();
      state.inviteBaselineValid = false;
      state.vanityBaselineValid = false;
      state.deletedInviteCandidates = [];
      state.observationGaps ||= [];
      if (restartGapStart && new Date(restartGapStart).getTime() < new Date(restartGapEnd).getTime()) {
        state.observationGaps.push({ started_at_utc: restartGapStart, ended_at_utc: restartGapEnd, cause: 'process_restart' });
        state.observationGaps = state.observationGaps.slice(-100);
      }
      state.lastInviteAccessFailures ||= [];
      for (const stay of Object.values(state.memberStays)) {
        stay.observation_status = 'gap_after_process_restart';
        stay.activation_allowed = false;
        stay.post_gap_message_recorded = Boolean(stay.post_gap_message_recorded);
      }
      const recovered = Object.values(state.pendingJoins);
      if (recovered.length) {
        const observedAt = this.isoNow();
        const records = [];
        for (const pending of recovered) {
          const row = {
            ...pending.row,
            source_type: 'unknown',
            attribution_method: 'pending_join_recovered_after_restart',
            attribution_certainty: 'not_evaluated',
            attribution_evidence_json: { reason: 'process_restarted_before_invite_comparison' },
            observation_status: 'gap_after_process_restart',
          };
          records.push({ dataset: 'joins', dedupeKey: 'join:' + pending.join_id, row });
          state.memberStays[pending.member_id] = {
            join_id: pending.join_id,
            join_timestamp_utc: row.joined_at_utc || row.timestamp_utc,
            member_name: row.member_name,
            is_bot: row.is_bot,
            activation_recorded: false,
            activation_allowed: false,
            observation_status: 'gap_after_process_restart',
            post_gap_message_recorded: false,
          };
        }
        state.pendingJoins = {};
        await this.store.commitOperationalRecords(this.guildId, records, state);
      } else {
        await this.store.setOperationalState(this.guildId, state);
      }
    });
    await this.reconcileInvites({ reason: 'startup_reconciliation' }).catch((error) => {
      this.logger.warn('O snapshot inicial de convites não foi obtido (' + blobErrorCode(error) + ').');
    });
  }

  async recordMemberJoin(member, baseRow, observedAt = this.isoNow()) {
    if (String(member.guild?.id || member.guildId || '') !== this.guildId) return false;
    const memberId = String(member.user?.id || member.id);
    const joinedAt = baseRow.joined_at_utc || null;
    const joinId = deterministicJoinId(this.guildId, memberId, joinedAt, observedAt);
    const row = {
      ...baseRow,
      timestamp_utc: timestamp(observedAt),
      join_id: joinId,
      invite_code: null,
      invite_creator_id: null,
      invite_creator_name: null,
      invite_created_at_utc: null,
      invite_channel_id: null,
      invite_channel_name: null,
      source_type: 'unknown',
      attribution_method: 'pending_counter_comparison',
      attribution_certainty: 'not_evaluated',
      attribution_evidence_json: null,
      observation_status: 'pending_invite_observation',
    };
    const pendingEntry = { join_id: joinId, member_id: memberId, row, enqueued_at_utc: timestamp(observedAt), gateway_gap_observed: this.gapPending };
    this.pendingJoinRows.set(joinId, { entry: pendingEntry, observedMonotonic: Date.now() });
    this.pendingJoinIds.add(joinId);
    await this.enqueue(async () => {
      const state = await this.getState();
      const joinedAtMs = joinedAt ? new Date(joinedAt).getTime() : null;
      const recordedGap = Number.isFinite(joinedAtMs)
        ? state.observationGaps.find((gap) => {
          const start = new Date(gap.started_at_utc).getTime();
          const end = gap.ended_at_utc ? new Date(gap.ended_at_utc).getTime() : Infinity;
          return Number.isFinite(start) && joinedAtMs >= start && joinedAtMs <= end;
        })
        : null;
      if (recordedGap) pendingEntry.gateway_gap_observed = true;
      if (state.memberStays[memberId]?.join_id === joinId) {
        this.pendingJoinIds.delete(joinId);
        this.pendingJoinRows.delete(joinId);
        return;
      }
      if (state.pendingJoins[joinId]) {
        this.pendingJoinRows.delete(joinId);
        return;
      }
      state.pendingJoins[joinId] = pendingEntry;
      await this.store.setOperationalState(this.guildId, state);
    });
    this.scheduleJoinFlush();
    return joinId;
  }

  scheduleJoinFlush() {
    if (this.joinTimer) return;
    const elapsed = Date.now() - this.lastInviteReadAt;
    const throttleWait = this.lastInviteReadAt && elapsed < this.minimumInviteReadIntervalMs
      ? this.minimumInviteReadIntervalMs - elapsed
      : 0;
    this.joinTimer = setTimeout(() => {
      this.joinTimer = null;
      this.flushPendingJoins().catch((error) => this.logger.warn('A atribuição de convites será recuperada depois (' + blobErrorCode(error) + ').'));
    }, Math.max(this.joinDebounceMs, throttleWait));
    this.joinTimer.unref?.();
  }

  async reconcileInvites({ reason = 'periodic_snapshot', allowAttribution = false } = {}) {
    return this.enqueue(async () => this.reconcileInvitesInQueue({ reason, allowAttribution }));
  }

  async reconcileInvitesInQueue({ reason, allowAttribution }) {
    const guild = await this.guild();
    const observedAt = this.isoNow();
    const state = await this.getState();
    if (!guild) {
      const failures = [{ endpoint: 'guild_invites', kind: 'guild_unavailable', code: 'GUILD_NOT_CACHED' }];
      const records = this.failureRecords(failures, observedAt, state);
      state.inviteBaselineValid = false;
      state.vanityBaselineValid = false;
      state.deletedInviteCandidates = [];
      state.lastInviteAccessFailures = failures;
      await this.store.commitOperationalRecords(this.guildId, records, state);
      return { failures, deltas: [], _snapshotObservedMonotonic: Date.now() };
    }

    const snapshot = await this.fetchSnapshotData(guild);
    const snapshotObservedMonotonic = Date.now();
    const records = this.failureRecords(snapshot.failures, observedAt, state);
    const deltas = [];
    const priorValid = state.inviteBaselineValid;
    const hadPriorSnapshot = Boolean(state.inviteBaselineAt || state.invites && Object.keys(state.invites).length);
    const regularSuccessful = Array.isArray(snapshot.invites);
    const newInvites = regularSuccessful ? Object.fromEntries(snapshot.invites.map((invite) => [invite.code, invite])) : state.invites;
    if (regularSuccessful) {
      for (const invite of snapshot.invites) {
        const previous = hadPriorSnapshot ? state.invites[invite.code] || null : null;
        if (!previous) {
          const discoveredType = reason === 'startup_reconciliation' && !hadPriorSnapshot
            ? 'discovered_at_startup'
            : hadPriorSnapshot ? 'discovered_during_reconciliation' : 'discovered_in_snapshot';
          records.push({
            dataset: 'invites',
            dedupeKey: 'invite-discovered:' + reason + ':' + invite.code + ':' + observedAt,
            row: createInviteRow({ observedAt, eventType: discoveredType, source: reason, invite, current: invite, evidence: { creation_time_is_discord_metadata: Boolean(invite.created_at_utc) } }),
          });
        }
        records.push({
          dataset: 'invites',
          dedupeKey: 'invite-snapshot:' + reason + ':' + invite.code + ':' + observedAt,
          row: createInviteRow({ observedAt, eventType: 'snapshot', source: reason, invite, previous, current: invite, evidence: { snapshot_invite_count: snapshot.invites.length } }),
        });
        if (previous && Number.isFinite(previous.uses) && Number.isFinite(invite.uses) && previous.uses !== invite.uses) {
          const delta = invite.uses - previous.uses;
          const evidence = { previous_uses: previous.uses, current_uses: invite.uses, delta, comparison_window_start_utc: state.inviteBaselineAt || null, comparison_window_included_gap: !priorValid };
          if (priorValid) deltas.push({ code: invite.code, delta, is_vanity: false, invite });
          records.push({
            dataset: 'invites',
            dedupeKey: 'invite-uses:' + invite.code + ':' + previous.uses + ':' + invite.uses + ':' + observedAt,
            row: createInviteRow({ observedAt, eventType: priorValid ? 'uses_changed' : 'uses_changed_during_gap', source: reason, invite, previous, current: invite, evidence }),
          });
        }
        if (previous && inviteSignature(previous) !== inviteSignature(invite)) {
          records.push({ dataset: 'invites', dedupeKey: 'invite-metadata:' + invite.code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'metadata_changed', source: reason, invite, previous, current: invite }) });
        }
      }
      if (hadPriorSnapshot) {
        for (const [code, previous] of Object.entries(state.invites)) {
          if (Object.hasOwn(newInvites, code)) continue;
          records.push({ dataset: 'invites', dedupeKey: 'invite-missing:' + code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'missing_from_snapshot', source: reason, invite: previous, previous, current: { uses: null }, evidence: { deletion_reason: 'not_available_from_api' } }) });
          const expired = previous.expires_at_utc && new Date(previous.expires_at_utc).getTime() <= new Date(observedAt).getTime();
          if (priorValid && !expired) state.deletedInviteCandidates.push({
            invite: previous,
            observed_at_utc: observedAt,
            previous_uses: previous.uses,
            uses_after: null,
            observation_source: 'snapshot_disappearance',
          });
        }
      }
      if (snapshot.invites.length === 0) {
        records.push({ dataset: 'invites', dedupeKey: 'invite-snapshot-empty:' + reason + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'snapshot_empty', source: reason, invite: {}, evidence: { snapshot_invite_count: 0 } }) });
      }
      state.invites = newInvites;
      state.inviteBaselineValid = true;
      state.inviteBaselineAt = observedAt;
    } else {
      state.inviteBaselineValid = false;
    }

    if (snapshot.vanity !== null) {
      const previous = state.vanity !== null ? state.vanity : null;
      const sameCode = previous && previous.code === snapshot.vanity.code;
      records.push({ dataset: 'invites', dedupeKey: 'vanity-snapshot:' + snapshot.vanity.code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'snapshot', source: reason, invite: { code: snapshot.vanity.code, uses: snapshot.vanity.uses, metadata: {} }, previous, current: { uses: snapshot.vanity.uses }, isVanity: true }) });
      if (previous && !sameCode) {
        records.push({ dataset: 'invites', dedupeKey: 'vanity-changed:' + previous.code + ':' + snapshot.vanity.code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'vanity_changed', source: reason, invite: { code: snapshot.vanity.code, uses: snapshot.vanity.uses, metadata: {} }, previous, current: { uses: snapshot.vanity.uses }, isVanity: true, evidence: { previous_code: previous.code, current_code: snapshot.vanity.code } }) });
      }
      if (sameCode && Number.isFinite(previous.uses) && Number.isFinite(snapshot.vanity.uses) && previous.uses !== snapshot.vanity.uses) {
        const delta = snapshot.vanity.uses - previous.uses;
        const invite = { code: snapshot.vanity.code, uses: snapshot.vanity.uses, metadata: {} };
        if (state.vanityBaselineValid) deltas.push({ code: snapshot.vanity.code, delta, is_vanity: true, invite });
        records.push({ dataset: 'invites', dedupeKey: 'vanity-uses:' + previous.uses + ':' + snapshot.vanity.uses + ':' + observedAt, row: createInviteRow({ observedAt, eventType: state.vanityBaselineValid ? 'uses_changed' : 'uses_changed_during_gap', source: reason, invite, previous, current: snapshot.vanity, isVanity: true, evidence: { previous_uses: previous.uses, current_uses: snapshot.vanity.uses, delta, comparison_window_included_gap: !state.vanityBaselineValid } }) });
      }
      state.vanity = snapshot.vanity;
      state.vanityBaselineValid = true;
      state.vanityBaselineAt = observedAt;
    } else if (snapshot.access.hasVanityFeature && !snapshot.access.canReadVanity) {
      state.vanityBaselineValid = false;
    } else if (!snapshot.access.hasVanityFeature) {
      if (state.vanity) records.push({ dataset: 'invites', dedupeKey: 'vanity-removed:' + state.vanity.code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'vanity_removed', source: reason, invite: { code: state.vanity.code, uses: state.vanity.uses, metadata: {} }, previous: state.vanity, current: { uses: null }, isVanity: true, evidence: { reason: 'guild_has_no_vanity_url_feature' } }) });
      state.vanity = null;
      state.vanityBaselineValid = true;
    } else if (snapshot.access.canReadVanity && !snapshot.vanityFailure) {
      if (state.vanity) records.push({ dataset: 'invites', dedupeKey: 'vanity-removed:' + state.vanity.code + ':' + observedAt, row: createInviteRow({ observedAt, eventType: 'vanity_removed', source: reason, invite: { code: state.vanity.code, uses: state.vanity.uses, metadata: {} }, previous: state.vanity, current: { uses: null }, isVanity: true, evidence: { reason: 'vanity_api_returned_no_code' } }) });
      state.vanity = null;
      state.vanityBaselineValid = true;
    } else if (snapshot.vanityFailure) {
      state.vanityBaselineValid = false;
    }

    state.deletedInviteCandidates = state.deletedInviteCandidates.filter((candidate) => {
      const age = new Date(observedAt).getTime() - new Date(candidate.observed_at_utc).getTime();
      return age >= 0 && age <= 30_000;
    }).slice(-100);
    state.lastInviteAccessFailures = snapshot.failures;
    if (snapshot.failures.some((failure) => failure.kind.includes('permission') && !['invite_metadata', 'invite_gateway_events'].includes(failure.endpoint))) this.retryPermissionCheckAt = this.now() + this.snapshotIntervalMs;
    await this.store.commitOperationalRecords(this.guildId, records, state);
    this.lastSnapshotAt = this.now();
    const comparison = {
      deltas,
      deletedCandidates: state.deletedInviteCandidates,
      baselineAt: state.inviteBaselineAt || null,
    };
    return { ...snapshot, _comparison: allowAttribution ? comparison : null, _snapshotObservedMonotonic: snapshotObservedMonotonic };
  }

  async flushJoinBatchAndReconcile() {
    if (this.joinFlushPromise) return this.joinFlushPromise;
    if (this.joinTimer) { clearTimeout(this.joinTimer); this.joinTimer = null; }
    this.joinFlushPromise = this.enqueue(async () => {
      const state = await this.getState();
      const pending = Object.values(state.pendingJoins);
      if (!pending.length) return 0;

      let observation = null;
      if (!this.gapPending && this.now() >= this.retryPermissionCheckAt) {
        observation = await this.reconcileInvitesInQueue({ reason: 'join_counter_comparison', allowAttribution: true });
      }
      const comparison = observation?._comparison;
      const snapshotObservedMonotonic = observation?._snapshotObservedMonotonic ?? Date.now();
      const accessFailures = observation?.failures || (!this.gapPending ? state.lastInviteAccessFailures || [] : []);
      const pendingById = new Map(Object.values(state.pendingJoins).map((entry) => [entry.join_id, entry]));
      for (const [joinId, pending] of this.pendingJoinRows) {
        if (pending.observedMonotonic <= snapshotObservedMonotonic) pendingById.set(joinId, pending.entry);
      }
      const pendingObservedWithSnapshot = [...pendingById.values()];
      const eligibleJoins = pendingObservedWithSnapshot.filter((join) => !join.gateway_gap_observed);
      const attribution = comparison && eligibleJoins.length
        ? inferInviteAttribution({ joins: eligibleJoins, ...comparison, observedAt: this.isoNow(), accessFailures })
        : {
          certainty: this.gapPending || accessFailures.length ? 'not_evaluated' : 'unknown',
          sourceType: 'unknown',
          method: this.gapPending ? 'observation_gap' : accessFailures.length ? 'permission_or_api_unavailable' : 'counter_observation_unavailable',
          selected: null,
          evidence: { comparison_observed_at_utc: this.isoNow(), joining_member_count: eligibleJoins.length, counter_deltas: [], candidate_codes: [], access_failures: accessFailures, gateway_observation_gap: this.gapPending },
        };

      const records = [];
      const after = normalizeOperationalState(await this.store.getOperationalState(this.guildId));
      const pendingAfterObservation = Object.values(after.pendingJoins);
      const recordsByJoinId = new Map(pendingAfterObservation.map((entry) => [entry.join_id, entry]));
      for (const entry of pendingObservedWithSnapshot) recordsByJoinId.set(entry.join_id, entry);
      const joinsToCommit = [...recordsByJoinId.values()];
      const members = { ...after.memberStays };
      for (const pendingJoin of joinsToCommit) {
        const row = { ...pendingJoin.row };
        const joinedDuringGap = this.gapPending || pendingJoin.gateway_gap_observed;
        if (joinedDuringGap) {
          row.source_type = 'unknown';
          row.attribution_method = this.gapPending ? 'observation_gap' : 'member_join_occurred_during_observation_gap';
          row.attribution_certainty = 'not_evaluated';
          row.observation_status = 'gateway_observation_gap';
        } else if (attribution.certainty === 'inferred_unambiguous' && attribution.selected) {
          const selected = attribution.selected;
          const invite = selected.invite || {};
          row.invite_code = selected.code || invite.code || null;
          row.invite_creator_id = selected.is_vanity ? null : invite.creator_id || null;
          row.invite_creator_name = selected.is_vanity ? null : invite.creator_name || null;
          row.invite_created_at_utc = selected.is_vanity ? null : invite.created_at_utc || null;
          row.invite_channel_id = selected.is_vanity ? null : invite.channel_id || null;
          row.invite_channel_name = selected.is_vanity ? null : invite.channel_name || null;
          row.source_type = selected.is_vanity ? 'vanity' : 'regular_invite';
          row.attribution_method = selected.candidate_method;
          row.attribution_certainty = 'inferred_unambiguous';
          row.observation_status = 'continuous';
        } else {
          row.source_type = attribution.sourceType;
          row.attribution_method = attribution.method;
          row.attribution_certainty = attribution.certainty;
          row.observation_status = this.gapPending ? 'gateway_observation_gap' : accessFailures.length ? 'access_or_api_failure' : 'continuous_no_unique_source';
        }
        row.attribution_evidence_json = joinedDuringGap
          ? { ...attribution.evidence, member_join_occurred_during_observation_gap: true }
          : attribution.evidence;
        records.push({ dataset: 'joins', dedupeKey: 'join:' + pendingJoin.join_id, row });
        members[pendingJoin.member_id] = {
          join_id: pendingJoin.join_id,
          join_timestamp_utc: row.joined_at_utc || row.timestamp_utc,
          member_name: row.member_name,
          is_bot: row.is_bot,
          activation_recorded: false,
          activation_allowed: !joinedDuringGap,
          observation_status: joinedDuringGap ? 'gateway_observation_gap' : 'continuous',
          post_gap_message_recorded: false,
        };
      }
      after.pendingJoins = {};
      after.memberStays = members;
      await this.store.commitOperationalRecords(this.guildId, records, after);
      for (const pendingJoin of joinsToCommit) {
        this.pendingJoinIds.delete(pendingJoin.join_id);
        this.pendingJoinRows.delete(pendingJoin.join_id);
      }
      return joinsToCommit.length;
    }).finally(() => { this.joinFlushPromise = null; });
    return this.joinFlushPromise;
  }

  async flushPendingJoins() { return this.flushJoinBatchAndReconcile(); }

  async recordFirstMessage(message, messageRow) {
    const memberId = message.author?.id || message.member?.user?.id;
    if (!memberId) return false;
    if (this.pendingJoinIds.size) await this.flushPendingJoins();
    const result = await this.enqueue(async () => {
      const state = await this.getState();
      const id = String(memberId);
      if (Object.values(state.pendingJoins).some((pending) => pending.member_id === id)) return { needsJoinFlush: true };
      const previous = state.memberStays[id];
      const stay = previous || {
        join_id: null,
        join_timestamp_utc: null,
        member_name: message.author?.username || null,
        is_bot: typeof message.author?.bot === 'boolean' ? message.author.bot : null,
        activation_recorded: false,
        activation_allowed: false,
        observation_status: 'join_not_observed',
        unknown_first_message_recorded: false,
      };
      const webhook = Boolean(message.webhookId);
      const system = Boolean(message.system);
      const messageAt = new Date(messageRow.timestamp_utc).getTime();
      const joinedAt = new Date(stay.join_timestamp_utc || '').getTime();
      if (stay.join_id && Number.isFinite(messageAt) && Number.isFinite(joinedAt) && messageAt < joinedAt) return false;
      const gap = this.gapPending || !stay.activation_allowed || stay.observation_status !== 'continuous';
      let status;
      if (webhook) status = 'excluded_webhook_message';
      else if (system) status = 'excluded_system_message';
      else if (gap) status = stay.join_id ? 'unknown_after_observation_gap' : 'unknown_tenure';
      else status = stay.activation_recorded ? null : 'activated';

      if (!status) return false;
      if ((status === 'excluded_system_message' || status === 'excluded_webhook_message') && stay.activation_recorded) return false;
      if (status === 'unknown_tenure' && stay.unknown_first_message_recorded) return false;
      if (status === 'unknown_after_observation_gap' && stay.post_gap_message_recorded) return false;
      if (status === 'excluded_system_message' && stay.excluded_system_message_recorded) return false;
      if (status === 'excluded_webhook_message' && stay.excluded_webhook_message_recorded) return false;

      const row = {
        timestamp_utc: messageRow.timestamp_utc,
        member_id: String(memberId),
        member_name: message.author?.username || message.author?.tag || stay.member_name || null,
        join_id: status === 'activated' || status.startsWith('excluded_') ? stay.join_id : null,
        join_timestamp_utc: status === 'activated' || status.startsWith('excluded_') ? stay.join_timestamp_utc : null,
        message_timestamp_utc: messageRow.timestamp_utc,
        message_id: String(message.id),
        channel_id: messageRow.channel_id,
        channel_name: messageRow.channel_name,
        category_id: messageRow.category_id,
        category_name: messageRow.category_name,
        is_bot: typeof message.author?.bot === 'boolean' ? message.author.bot : null,
        is_system_message: system,
        is_webhook: webhook,
        webhook_id: message.webhookId ? String(message.webhookId) : null,
        activation_status: status,
        observation_status: status === 'activated' ? 'continuous_from_observed_join' : status,
        candidate_join_id: status === 'unknown_after_observation_gap' ? stay.join_id : null,
      };
      if (status === 'activated') stay.activation_recorded = true;
      else if (status === 'unknown_tenure') stay.unknown_first_message_recorded = true;
      else if (status === 'unknown_after_observation_gap') stay.post_gap_message_recorded = true;
      else if (status === 'excluded_system_message') stay.excluded_system_message_recorded = true;
      else if (status === 'excluded_webhook_message') stay.excluded_webhook_message_recorded = true;
      state.memberStays[id] = stay;
      await this.store.commitOperationalRecords(this.guildId, [{ dataset: 'activation', dedupeKey: 'activation:' + (row.join_id || row.candidate_join_id || 'unknown:' + id) + ':' + row.message_id, row }], state);
      return { recorded: status === 'activated', needsJoinFlush: false };
    });
    if (result?.needsJoinFlush) {
      await this.flushPendingJoins();
      return this.recordFirstMessage(message, messageRow);
    }
    return result?.recorded || false;
  }

  async recordMemberLeave(member, baseRow, observedAt = this.isoNow()) {
    if (String(member.guild?.id || member.guildId || '') !== this.guildId) return false;
    if (this.pendingJoinIds.size) await this.flushPendingJoins();
    const result = await this.enqueue(async () => {
      const state = await this.getState();
      const memberId = String(member.user?.id || member.id);
      if (Object.values(state.pendingJoins).some((pending) => pending.member_id === memberId)) return { needsJoinFlush: true };
      const stay = state.memberStays[memberId] || null;
      const leaveAt = timestamp(observedAt);
      const row = {
        ...baseRow,
        timestamp_utc: leaveAt,
        join_id: stay?.join_id || null,
        join_timestamp_utc: stay?.join_timestamp_utc || baseRow.joined_at_utc || null,
        leave_timestamp_utc: leaveAt,
        observation_status: stay?.observation_status || 'join_not_observed',
      };
      delete state.memberStays[memberId];
      const dedupeKey = stay?.join_id ? 'leave:' + stay.join_id : 'leave-unknown:' + memberId + ':' + (baseRow.joined_at_utc || leaveAt);
      await this.store.commitOperationalRecords(this.guildId, [{ dataset: 'leaves', dedupeKey, row }], state);
      return { recorded: true, needsJoinFlush: false };
    });
    if (result?.needsJoinFlush) {
      await this.flushPendingJoins();
      return this.recordMemberLeave(member, baseRow, observedAt);
    }
    return result?.recorded || false;
  }

  async recordInviteCreate(invite) {
    const guildId = invite.guildId || invite.guild?.id;
    if (!guildId || String(guildId) !== this.guildId || !invite.code) return false;
    return this.enqueue(async () => {
      const observedAt = this.isoNow();
      const item = serializeInvite(invite);
      const state = await this.getState();
      const previous = state.invites[item.code] || null;
      state.invites[item.code] = item;
      const record = { dataset: 'invites', dedupeKey: 'invite-created:' + item.code + ':' + (item.created_at_utc || observedAt), row: createInviteRow({ observedAt, eventType: 'created', source: 'gateway_event', invite: item, previous, current: item }) };
      await this.store.commitOperationalRecords(this.guildId, [record], state);
      return true;
    });
  }

  async recordInviteDelete(invite) {
    const guildId = invite.guildId || invite.guild?.id;
    if (!guildId || String(guildId) !== this.guildId || !invite.code) return false;
    return this.enqueue(async () => {
      const observedAt = this.isoNow();
      const code = String(invite.code);
      const state = await this.getState();
      const previous = state.invites[code] || null;
      const observed = serializeInvite(invite);
      const item = {
        ...(previous || {}),
        ...Object.fromEntries(Object.entries(observed).filter(([, value]) => value !== null)),
        code,
        metadata: { ...(previous?.metadata || {}), ...(observed.metadata || {}) },
      };
      state.deletedInviteCandidates = [...state.deletedInviteCandidates, {
        invite: item,
        observed_at_utc: observedAt,
        previous_uses: previous?.uses ?? null,
        uses_after: observed.uses,
        observation_source: 'gateway_event',
      }].slice(-100);
      delete state.invites[code];
      const row = createInviteRow({ observedAt, eventType: 'deleted', source: 'gateway_event', invite: item, previous, current: { uses: observed.uses } });
      await this.store.commitOperationalRecords(this.guildId, [{ dataset: 'invites', dedupeKey: 'invite-deleted:' + code + ':' + observedAt, row }], state);
      return true;
    });
  }

  async markObservationGap(event, details = {}) {
    this.gapPending = true;
    return this.enqueue(async () => {
      const observedAt = this.isoNow();
      const state = await this.getState();
      state.observationGaps ||= [];
      if (!state.observationGaps.some((gap) => !gap.ended_at_utc)) {
        state.observationGaps.push({ started_at_utc: observedAt, ended_at_utc: null, cause: event, shard_id: details.shard_id === undefined ? null : String(details.shard_id) });
        state.observationGaps = state.observationGaps.slice(-100);
      }
      state.inviteBaselineValid = false;
      state.vanityBaselineValid = false;
      state.deletedInviteCandidates = [];
      for (const stay of Object.values(state.memberStays)) {
        stay.observation_status = 'gateway_gap:' + event;
        stay.activation_allowed = false;
        stay.post_gap_message_recorded = false;
      }
      const records = [{
        dataset: 'uptime',
        dedupeKey: 'uptime-acquisition-gap:' + event + ':' + observedAt,
        row: { timestamp_utc: observedAt, event: 'acquisition_observation_gap', shard_id: details.shard_id === undefined ? null : String(details.shard_id), previous_heartbeat_utc: null, details_json: { cause: event, ...details } },
      }];
      await this.store.commitOperationalRecords(this.guildId, records, state);
    });
  }

  async reconnectAfterGap(reason = 'gateway_resumed') {
    try {
      await this.reconcileInvites({ reason, allowAttribution: false });
      await this.enqueue(async () => {
        const state = await this.getState();
        const openGap = [...state.observationGaps].reverse().find((gap) => !gap.ended_at_utc);
        if (openGap) openGap.ended_at_utc = this.isoNow();
        await this.store.setOperationalState(this.guildId, state);
      });
      this.gapPending = false;
      return true;
    } catch (error) {
      this.logger.warn('A linha de base de convites após a reconexão não foi atualizada (' + blobErrorCode(error) + ').');
      return false;
    }
  }

  async tick() {
    if (this.pendingJoinIds.size) await this.flushPendingJoins();
    if (this.now() - this.lastSnapshotAt >= this.snapshotIntervalMs) await this.reconcileInvites({ reason: 'periodic_snapshot', allowAttribution: false });
  }

  async stop() {
    if (this.joinTimer) { clearTimeout(this.joinTimer); this.joinTimer = null; }
    if (this.pendingJoinIds.size) await this.flushPendingJoins();
    await this.stateQueue;
  }
}

module.exports = {
  DEFAULT_OPERATIONAL_STATE,
  deterministicJoinId,
  serializeInvite,
  createInviteRow,
  inferInviteAttribution,
  normalizeOperationalState,
  HistoricalAcquisitionCollector,
};
