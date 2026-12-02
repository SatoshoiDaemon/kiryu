const { SlashCommandBuilder } = require('discord.js');
const { getAccount, transferFragments, bankTransfer } = require('../../modules/economyService');
const { replyV2 } = require('../../modules/components');
const { walletContainer, payload, respond } = require('../../modules/economyViews');
const { formatFragments } = require('../../modules/economyUtils');
const { say } = require('../../modules/personality');
const config = require('../../config');

const data = new SlashCommandBuilder().setName('wallet').setDescription('Consulte e movimente sua carteira e seu banco.')
  .addSubcommand((sub) => sub.setName('balance').setDescription('Veja sua carteira e banco ou os de outro membro')
    .addUserOption((option) => option.setName('member').setDescription('Membro para consultar; vazio mostra sua conta').setRequired(false)))
  .addSubcommand((sub) => sub.setName('transfer').setDescription('Envie Fragmentos da carteira a outro membro')
    .addUserOption((option) => option.setName('member').setDescription('Destinatário').setRequired(true))
    .addIntegerOption((option) => option.setName('amount').setDescription('Quantidade de Fragmentos').setMinValue(1).setMaxValue(1000000000000).setRequired(true)))
  .addSubcommand((sub) => sub.setName('deposit').setDescription('Deposite Fragmentos da carteira no banco')
    .addIntegerOption((option) => option.setName('amount').setDescription('Quantidade de Fragmentos').setMinValue(1).setMaxValue(1000000000000).setRequired(true)))
  .addSubcommand((sub) => sub.setName('withdraw').setDescription('Transfira Fragmentos do banco para a carteira')
    .addIntegerOption((option) => option.setName('amount').setDescription('Quantidade de Fragmentos').setMinValue(1).setMaxValue(1000000000000).setRequired(true)));

async function execute(interaction) {
  if (interaction.guildId !== config.guildId) return;
  const action = interaction.options.getSubcommand();
  if (action === 'balance') {
    const member = interaction.options.getUser('member') || interaction.user;
    const account = await getAccount(interaction.guildId, member.id);
    return respond(interaction, payload(walletContainer(member, account, interaction.user.id, member.id === interaction.user.id)));
  }
  if (action === 'transfer') {
    const recipient = interaction.options.getUser('member');
    const amount = interaction.options.getInteger('amount');
    const result = await transferFragments({ guildId: interaction.guildId, senderId: interaction.user.id, recipientId: recipient.id, amount, interactionId: interaction.id });
    return replyV2(interaction, '# Transferência concluída\n' + say('transfer') + '\n\nVocê enviou **' + formatFragments(amount) + '** para ' + recipient + '.\n**Carteira:** ' + formatFragments(result.sender.wallet), { accentColor: config.visual.fragments });
  }
  const amount = interaction.options.getInteger('amount');
  const account = await bankTransfer({ guildId: interaction.guildId, userId: interaction.user.id, amount, direction: action, interactionId: interaction.id });
  const movement = action === 'deposit' ? 'depositados no banco' : 'transferidos do banco para a carteira';
  return replyV2(interaction, '# Saldo atualizado\n**' + formatFragments(amount) + '** ' + movement + '.\n\n**Carteira:** ' + formatFragments(account.wallet) + '\n**Banco:** ' + formatFragments(account.bank), { accentColor: config.visual.fragments });
}

module.exports = { data, execute };
