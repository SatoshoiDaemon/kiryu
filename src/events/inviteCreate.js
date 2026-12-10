const { recordHistorical } = require('../modules/historicalArchive');

function execute(invite) {
  recordHistorical('recordInviteCreate', invite);
}

module.exports = { name: 'inviteCreate', execute };
