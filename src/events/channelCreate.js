const { recordHistorical } = require('../modules/historicalArchive');

function execute(channel) {
  recordHistorical('recordChannel', 'created', null, channel);
}

module.exports = { name: 'channelCreate', execute };
