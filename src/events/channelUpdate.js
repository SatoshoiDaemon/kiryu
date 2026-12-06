const { recordHistorical } = require('../modules/historicalArchive');

function execute(oldChannel, newChannel) {
  recordHistorical('recordChannel', 'updated', oldChannel, newChannel);
}

module.exports = { name: 'channelUpdate', execute };
