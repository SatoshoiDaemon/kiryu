const { recordHistorical } = require('../modules/historicalArchive');

function execute(channel) {
  recordHistorical('recordChannel', 'deleted', channel, null);
}

module.exports = { name: 'channelDelete', execute };
