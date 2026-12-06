const { recordHistorical } = require('../modules/historicalArchive');

function execute(member) {
  recordHistorical('recordMemberJoin', member);
}

module.exports = { name: 'guildMemberAdd', execute };
