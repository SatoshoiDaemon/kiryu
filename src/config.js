const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config({ quiet: true });

const projectRoot = path.resolve(__dirname, '..');

function resolveProjectPath(value, defaultPath) {
  const configuredPath = value || defaultPath;
  return path.isAbsolute(configuredPath)
    ? path.normalize(configuredPath)
    : path.resolve(projectRoot, configuredPath);
}

function positiveInteger(value, fallback, minimum) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

function parseIdList(value) {
  return [...new Set(String(value || '').split(',').map((id) => id.trim()).filter((id) => /^\d+$/.test(id)))];
}

const config = {
  token: process.env.DISCORD_TOKEN || process.env.DICORD_TOKEN,
  clientId: process.env.CLIENT_ID,
  guildId: process.env.SERVER_ID,
  mongoUri: process.env.MONGODB_URI,
  mongoDbName: process.env.MONGODB_DB_NAME || 'kiryu',
  prefix: process.env.COMMAND_PREFIX || '$',
  ownerId: '1290969388933054528',
  visual: {
    assetBaseUrl: (process.env.KIRYU_ASSET_BASE_URL || 'https://raw.githubusercontent.com/SatoshoiDaemon/kiryu/main/assets').replace(/\/$/, ''),
    dividerUrl: process.env.KIRYU_DIVIDER_URL || (process.env.KIRYU_ASSET_BASE_URL || 'https://raw.githubusercontent.com/SatoshoiDaemon/kiryu/main/assets').replace(/\/$/, '') + '/kiryu-divider.gif',
    brand: 0x9D174D,
    xp: 0xC0265A,
    fragments: 0xE8A317,
    orbs: 0x7654C9,
    store: 0x168A68,
    casino: 0x7C3AED,
    profile: 0xD9467C,
    success: 0x168A68,
    error: 0xC83E4D,
  },
  timezone: 'America/Sao_Paulo',
  certificates: {
    ca: resolveProjectPath(process.env.MONGODB_CA_FILE, 'certs/ca-certificate.crt'),
    certificate: resolveProjectPath(process.env.MONGODB_CERT_FILE, 'certs/certificate.pem'),
    key: resolveProjectPath(process.env.MONGODB_KEY_FILE, 'certs/private-key.key'),
  },
  historicalArchive: {
    enabled: String(process.env.KIRYU_ARCHIVE_ENABLED || 'true').trim().toLowerCase() !== 'false',
    rootDir: resolveProjectPath(process.env.KIRYU_ARCHIVE_DIR, 'data/archive'),
    announcementChannelIds: parseIdList(process.env.KIRYU_ARCHIVE_ANNOUNCEMENT_CHANNEL_IDS),
    syncIntervalMs: positiveInteger(process.env.KIRYU_ARCHIVE_SYNC_INTERVAL_MS, 300000, 30000),
    serverSnapshotIntervalMs: positiveInteger(process.env.KIRYU_ARCHIVE_SERVER_SNAPSHOT_INTERVAL_MS, 900000, 60000),
    heartbeatIntervalMs: positiveInteger(process.env.KIRYU_ARCHIVE_HEARTBEAT_INTERVAL_MS, 60000, 15000),
    inviteSnapshotIntervalMs: positiveInteger(process.env.KIRYU_ARCHIVE_INVITE_SNAPSHOT_INTERVAL_MS, 900000, 60000),
    inviteJoinDebounceMs: positiveInteger(process.env.KIRYU_ARCHIVE_INVITE_JOIN_DEBOUNCE_MS, 350, 0),
    inviteReadMinimumIntervalMs: positiveInteger(process.env.KIRYU_ARCHIVE_INVITE_READ_INTERVAL_MS, 1000, 0),
  },
};

module.exports = config;
