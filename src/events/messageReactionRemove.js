const { recordHistorical } = require('../modules/historicalArchive');

function execute(reaction, user) {
  recordHistorical('recordReaction', reaction, user, 'removed');
}

module.exports = { name: 'messageReactionRemove', execute };
