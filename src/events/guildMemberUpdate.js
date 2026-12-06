const { recordHistorical } = require('../modules/historicalArchive');

function execute(oldMember, newMember) {
  recordHistorical('recordMemberRoles', oldMember, newMember);
}

module.exports = { name: 'guildMemberUpdate', execute };
