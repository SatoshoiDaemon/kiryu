const { recordHistorical } = require('../modules/historicalArchive');

function execute(member) {
  recordHistorical('recordMemberLeave', member);
}

module.exports = { name: 'guildMemberRemove', execute };
