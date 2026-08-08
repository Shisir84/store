import { Client, GatewayIntentBits, ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { getDb } from './db.js';

let discordClient: Client | null = null;

export async function initDiscordBot() {
  try {
    const db = getDb();
    const ds = db.discordSettings;

    if (!ds || !ds.enabled || !ds.botToken) {
      if (discordClient) {
        console.log('[DISCORD BOT] Disconnecting existing bot client (disabled or token missing)');
        discordClient.destroy();
        discordClient = null;
      }
      return;
    }

    if (discordClient) {
      console.log('[DISCORD BOT] Re-initializing Discord Bot Client...');
      try {
        discordClient.destroy();
      } catch (_) {}
      discordClient = null;
    }

    console.log('[DISCORD BOT] Starting Discord Gateway Bot Client...');

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
      ]
    });

    client.on('ready', () => {
      console.log(`[DISCORD BOT] Logged in as ${client.user?.tag}! Listening for button interactions...`);
    });

    client.on('interactionCreate', async (interaction: any) => {
      try {
        // 1. BUTTON CLICK INTERACTION
        if (interaction.isButton()) {
          const customId = interaction.customId || '';

          // ACCEPT PAYMENT BUTTON
          if (customId.startsWith('accept_order_') || customId.startsWith('accept_payment_') || customId === 'accept_payment') {
            // CRITICAL: Immediately defer update within <5ms to prevent "Volex didn't respond in time"
            await interaction.deferUpdate();

            let orderId = '';
            if (customId.startsWith('accept_order_')) orderId = customId.split('accept_order_')[1];
            else if (customId.startsWith('accept_payment_')) orderId = customId.split('accept_payment_')[1];

            const staffUsername = interaction.user?.username || 'Staff';
            const staffId = interaction.user?.id || 'Unknown';

            const { getOrderDb, updateOrderDb, logAudit } = await import('./dbConnection.js');
            const order = orderId ? await getOrderDb(orderId) : null;

            if (!order) {
              await interaction.followUp({ content: '❌ Order not found in database.', ephemeral: true });
              return;
            }

            if (order.status === 'PAYMENT_ACCEPTED' || order.status === 'COMPLETED' || order.status === 'DELIVERED' || order.status === 'PAYMENT_REJECTED' || order.status === 'CANCELLED') {
              await interaction.followUp({ content: `⚠️ Order **${order.orderNumber || order.id}** has already been processed (Status: ${order.status}).`, ephemeral: true });
              return;
            }

            const processedAt = new Date().toISOString();
            const oldStatus = order.status;

            // Update MongoDB and local JSON DB
            await updateOrderDb(order.id, {
              status: 'PAYMENT_ACCEPTED',
              payment_status: 'PAYMENT_ACCEPTED',
              order_status: 'COMPLETED',
              acceptedBy: staffUsername,
              accepted_by: staffUsername,
              processedAt,
              processed_at: processedAt,
              updatedAt: processedAt,
              updated_at: processedAt
            });

            await logAudit('PAYMENT_ACCEPTED', order.id, staffId, staffUsername, oldStatus, 'PAYMENT_ACCEPTED', `Payment accepted via Discord button by ${staffUsername}`);

            // Trigger Post-Payment Fulfillment Workflow (RCON, Delivery, Ticket msg)
            const { handlePaymentSuccess } = await import('./orders.js');
            await handlePaymentSuccess(order.id, 'DISCORD_APPROVAL');

            // Build updated embed
            const currentDb = getDb();
            const serverName = currentDb.servers?.find((s: any) => s.id === order.serverId)?.name || 'Unknown';
            const updatedEmbed = {
              title: 'VOLEXMC ORDER - PAYMENT ACCEPTED',
              color: 0x2ECC71, // Green
              fields: [
                { name: 'Order ID', value: order.orderNumber || order.id, inline: true },
                { name: 'Minecraft Username', value: order.minecraftUsername || order.customerName || 'N/A', inline: true },
                { name: 'Server', value: serverName, inline: true },
                { name: 'Product', value: order.productName || 'Unknown', inline: true },
                { name: 'Payment Method', value: order.paymentMethod || 'Unknown', inline: true },
                { name: 'Amount', value: `${order.currency || 'USD'} ${order.amount}`, inline: true },
                { name: 'Payment Status', value: 'PAYMENT_ACCEPTED', inline: true },
                { name: 'Order Status', value: 'COMPLETED', inline: true },
                { name: 'Accepted By', value: staffUsername, inline: true },
                { name: 'Processed At', value: new Date(processedAt).toLocaleString(), inline: true }
              ]
            };

            await interaction.editReply({
              content: `✅ Payment accepted by **${staffUsername}**.`,
              embeds: [updatedEmbed],
              components: [] // Disable buttons
            });
            return;
          }

          // REJECT PAYMENT BUTTON
          if (customId.startsWith('reject_order_') || customId.startsWith('reject_payment_') || customId === 'reject_payment') {
            let orderId = '';
            if (customId.startsWith('reject_order_')) orderId = customId.split('reject_order_')[1];
            else if (customId.startsWith('reject_payment_')) orderId = customId.split('reject_payment_')[1];

            const modal = new ModalBuilder()
              .setCustomId(`reject_modal_${orderId}`)
              .setTitle('Reject Payment');

            const reasonInput = new TextInputBuilder()
              .setCustomId('reason')
              .setLabel('Rejection Reason (Optional)')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(false)
              .setMaxLength(500);

            const row = new ActionRowBuilder<TextInputBuilder>().addComponents(reasonInput);
            modal.addComponents(row);

            // Open Modal immediately as the primary interaction response
            await interaction.showModal(modal);
            return;
          }
        }

        // 2. MODAL SUBMIT INTERACTION
        if (interaction.isModalSubmit()) {
          const customId = interaction.customId || '';
          if (customId.startsWith('reject_modal_')) {
            // CRITICAL: Immediately defer update within <5ms
            await interaction.deferUpdate();

            const orderId = customId.split('reject_modal_')[1];
            const reason = interaction.fields.getTextInputValue('reason') || 'No reason provided';

            const staffUsername = interaction.user?.username || 'Staff';
            const staffId = interaction.user?.id || 'Unknown';

            const { getOrderDb, updateOrderDb, logAudit } = await import('./dbConnection.js');
            const order = orderId ? await getOrderDb(orderId) : null;

            if (!order) {
              await interaction.followUp({ content: '❌ Order not found.', ephemeral: true });
              return;
            }

            if (order.status === 'PAYMENT_ACCEPTED' || order.status === 'COMPLETED' || order.status === 'DELIVERED' || order.status === 'PAYMENT_REJECTED' || order.status === 'CANCELLED') {
              await interaction.followUp({ content: `⚠️ Order **${order.orderNumber || order.id}** has already been processed (Status: ${order.status}).`, ephemeral: true });
              return;
            }

            const processedAt = new Date().toISOString();
            const oldStatus = order.status;

            await updateOrderDb(order.id, {
              status: 'PAYMENT_REJECTED',
              payment_status: 'PAYMENT_REJECTED',
              order_status: 'CANCELLED',
              rejectedBy: staffUsername,
              rejected_by: staffUsername,
              rejectionReason: reason,
              processedAt,
              processed_at: processedAt,
              updatedAt: processedAt,
              updated_at: processedAt
            });

            await logAudit('PAYMENT_REJECTED', order.id, staffId, staffUsername, oldStatus, 'PAYMENT_REJECTED', `Payment rejected via Discord modal. Reason: ${reason}`);

            const currentDb = getDb();
            const serverName = currentDb.servers?.find((s: any) => s.id === order.serverId)?.name || 'Unknown';
            const updatedEmbed = {
              title: 'VOLEXMC ORDER - PAYMENT REJECTED',
              color: 0xE74C3C, // Red
              fields: [
                { name: 'Order ID', value: order.orderNumber || order.id, inline: true },
                { name: 'Minecraft Username', value: order.minecraftUsername || order.customerName || 'N/A', inline: true },
                { name: 'Server', value: serverName, inline: true },
                { name: 'Product', value: order.productName || 'Unknown', inline: true },
                { name: 'Payment Method', value: order.paymentMethod || 'Unknown', inline: true },
                { name: 'Amount', value: `${order.currency || 'USD'} ${order.amount}`, inline: true },
                { name: 'Payment Status', value: 'PAYMENT_REJECTED', inline: true },
                { name: 'Order Status', value: 'CANCELLED', inline: true },
                { name: 'Rejected By', value: staffUsername, inline: true },
                { name: 'Rejection Reason', value: reason, inline: false },
                { name: 'Processed At', value: new Date(processedAt).toLocaleString(), inline: true }
              ]
            };

            await interaction.editReply({
              content: `❌ Payment rejected by **${staffUsername}**.\nReason: ${reason}`,
              embeds: [updatedEmbed],
              components: [] // Disable buttons
            });
            return;
          }
        }
      } catch (err: any) {
        console.error('[DISCORD BOT] Interaction processing error:', err);
      }
    });

    await client.login(ds.botToken);
    discordClient = client;
  } catch (err: any) {
    console.error('[DISCORD BOT] Bot Login/Initialization error:', err?.message || err);
  }
}

export function stopDiscordBot() {
  if (discordClient) {
    try {
      discordClient.destroy();
    } catch (_) {}
    discordClient = null;
  }
}
