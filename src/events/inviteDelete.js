const { recordHistorical } = require('../modules/historicalArchive');

function execute(invite) {
  recordHistorical('recordInviteDelete', invite);
}

module.exports = { name: 'inviteDelete', execute };
