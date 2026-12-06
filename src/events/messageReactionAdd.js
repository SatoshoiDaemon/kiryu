const { recordHistorical } = require('../modules/historicalArchive');

function execute(reaction, user) {
  recordHistorical('recordReaction', reaction, user, 'added');
}

module.exports = { name: 'messageReactionAdd', execute };
