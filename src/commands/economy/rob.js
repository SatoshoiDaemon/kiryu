const { SlashCommandBuilder } = require('discord.js');
const { attemptRobbery } = require('../../modules/economyService');
const { replyV2 } = require('../../modules/components');
const { formatFragments } = require('../../modules/economyUtils');
const config = require('../../config');

const data = new SlashCommandBuilder().setName('rob').setDescription('Tente roubar Fragmentos da carteira de outro membro.')
  .addUserOption((option) => option.setName('member').setDescription('Alvo da tentativa').setRequired(true))
  .addIntegerOption((option) => option.setName('amount').setDescription('Quanto você tentará roubar').setMinValue(1).setMaxValue(1000000000000).setRequired(true));

function roleIds(member) {
  const roles = member?.roles;
  return roles?.cache?.keys ? [...roles.cache.keys()] : Array.isArray(roles) ? roles : [];
}

async function execute(interaction) {
  if (interaction.guildId !== config.guildId) return;
  const target = interaction.options.getUser('member');
  if (!target || target.bot || target.id === interaction.user.id) throw new RangeError('Escolha outro membro humano do servidor como alvo.');
  const member = await interaction.guild.members.fetch(target.id).catch(() => null);
  if (!member) throw new RangeError('O alvo precisa ser membro deste servidor.');
  const result = await attemptRobbery({
    guildId: interaction.guildId,
    thiefId: interaction.user.id,
    targetId: target.id,
    targetRoleIds: roleIds(member),
    amount: interaction.options.getInteger('amount'),
    interactionId: interaction.id,
  });
  if (result.succeeded) {
    await replyV2(interaction, '# Roubo concluído\nVocê conseguiu tirar **' + formatFragments(result.amount) + '** da carteira de ' + target + '.\n\n**Chance aplicada:** ' + result.chancePercent + '%\n**Sua carteira:** ' + formatFragments(result.thief.wallet), { accentColor: config.visual.fragments });
  } else {
    await replyV2(interaction, '# Roubo frustrado\nA tentativa contra ' + target + ' falhou. A multa foi de **' + formatFragments(result.fine) + '** sobre os **' + formatFragments(result.attemptedAmount) + '** tentados.\n\n**Chance aplicada:** ' + result.chancePercent + '%\n**Sua carteira:** ' + formatFragments(result.thief.wallet), { accentColor: config.visual.error });
  }
}

module.exports = { data, execute };
