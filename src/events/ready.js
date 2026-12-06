const { Events } = require('discord.js');
const { registerSlashCommands } = require('../handlers/registerSlashCommands');
const { startVoiceXp } = require('../modules/voiceXp');
const logger = require('../logger');
const { startPersistentTasks } = require('../modules/persistentTasks');
const { startHistoricalArchive } = require('../modules/historicalArchive');

async function execute(client) {
  logger.info('Kiryu conectado ao Discord como ' + client.user.tag + '.');
  await startHistoricalArchive(client);
  startVoiceXp(client);
  startPersistentTasks(client);
  try {
    await registerSlashCommands(client);
  } catch {
    logger.error('O bot iniciou, mas a sincronização dos comandos slash falhou.');
  }
}

module.exports = { name: Events.ClientReady, once: true, execute };
