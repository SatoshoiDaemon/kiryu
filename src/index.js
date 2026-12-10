const { Client, GatewayIntentBits, Partials } = require('discord.js');
const config = require('./config');
const logger = require('./logger');
const { connectDatabase, initializeDatabase, closeDatabase } = require('./database');
const { loadCommands } = require('./handlers/loadCommands');
const { loadEvents } = require('./handlers/loadEvents');
const { stopVoiceXp } = require('./modules/voiceXp');
const { cancelAllRequests, waitForRequests } = require('./modules/aiGateway');
const { clearConversationState } = require('./modules/aiConversation');
const { stopPersistentTasks } = require('./modules/persistentTasks');
const { stopHistoricalArchive } = require('./modules/historicalArchive');

function validateRuntimeConfig() {
  const missing = [];
  if (!config.token) missing.push('DISCORD_TOKEN (ou DICORD_TOKEN)');
  if (!config.clientId) missing.push('CLIENT_ID');
  if (!config.guildId) missing.push('SERVER_ID');
  if (!config.mongoUri) missing.push('MONGODB_URI');
  if (missing.length) throw new Error('Variáveis obrigatórias ausentes: ' + missing.join(', '));
}

async function createBot() {
  validateRuntimeConfig();
  await connectDatabase();
  await initializeDatabase();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildInvites,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });
  client.config = config;
  client.commands = loadCommands();
  loadEvents(client);
  client.on('error', (error) => logger.error('Erro no cliente Discord (' + (error?.code || error?.name || 'erro') + ').'));
  await client.login(config.token);
  return client;
}

async function shutdown(client) {
  await stopHistoricalArchive();
  stopVoiceXp();
  stopPersistentTasks();
  cancelAllRequests();
  await waitForRequests();
  clearConversationState();
  if (client) client.destroy();
  await closeDatabase().catch(() => {});
}

if (require.main === module) {
  let client;
  createBot()
    .then((startedClient) => { client = startedClient; })
    .catch(async (error) => {
      logger.error('Inicialização interrompida (' + (error?.code || error?.name || 'erro desconhecido') + ').');
      process.exitCode = 1;
      await shutdown(client);
    });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      logger.info('Encerrando o Kiryu.');
      shutdown(client).finally(() => process.exit());
    });
  }
}

module.exports = { createBot, validateRuntimeConfig, shutdown };
