const TelegramBot = require('node-telegram-bot-api');
const { Client } = require('@notionhq/client');
const axios = require('axios');

// Configuration - You'll set these as environment variables
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const SLACK_WEBHOOK = process.env.SLACK_WEBHOOK;
const NOTION_TOKEN = process.env.NOTION_TOKEN;
const NOTION_DATABASE_ID = process.env.NOTION_DATABASE_ID;

// Initialize clients
const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const notion = new Client({ auth: NOTION_TOKEN });

// Store for tracking lead escalations
const leadTimers = new Map();

// Parse lead from message
function parseLead(message) {
  const lines = message.text.split('\n').filter(line => line.trim());
  
  const lead = {
    raw: message.text,
    timestamp: new Date().toISOString(),
    doorKnocker: message.from.first_name || 'Unknown',
  };

  // Parse standard fields
  lines.forEach((line, i) => {
    const clean = line.trim();
    
    // First line is usually the name
    if (i === 0 && !clean.match(/^\d/)) {
      lead.name = clean;
    }
    
    // Look for address (contains numbers and street indicators)
    if (clean.match(/\d+.*(?:Dr\.|St\.|Ave\.|Rd\.|Lane|Street|Drive|Avenue|Road|Way|Blvd)/i)) {
      lead.address = clean;
    }
    
    // Look for phone (various formats)
    if (clean.match(/\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/)) {
      lead.phone = clean.match(/\d{3}[-.\s]?\d{3}[-.\s]?\d{4}/)[0];
    }
    
    // Look for email
    if (clean.match(/[\w.-]+@[\w.-]+\.\w+/)) {
      lead.email = clean.match(/[\w.-]+@[\w.-]+\.\w+/)[0];
    }
    
    // Look for dollar amounts
    if (clean.match(/\$[\d,]+/)) {
      lead.value = clean.match(/\$[\d,]+/)[0];
    }
  });
  
  // Everything else is notes
  lead.notes = lines.slice(1).join('\n');
  
  return lead;
}

// Post to Slack
async function postToSlack(lead) {
  const timestamp = new Date().toLocaleString('en-US', { 
    timeZone: 'America/Chicago',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });

  const slackMessage = {
    blocks: [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: `🚪 NEW LEAD - ${timestamp}`,
          emoji: true
        }
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Name:*\n${lead.name || 'Not provided'}`
          },
          {
            type: "mrkdwn",
            text: `*Phone:*\n${lead.phone || 'Not provided'}`
          },
          {
            type: "mrkdwn",
            text: `*Address:*\n${lead.address || 'Not provided'}`
          },
          {
            type: "mrkdwn",
            text: `*Value:*\n${lead.value || 'Not provided'}`
          }
        ]
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Notes:*\n${lead.notes || 'No notes'}`
        }
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Source:* ${lead.doorKnocker}`
        }
      },
      {
        type: "divider"
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "👀 Claim This Lead",
              emoji: true
            },
            style: "primary",
            value: "claim_lead"
          }
        ]
      }
    ]
  };

  try {
    await axios.post(SLACK_WEBHOOK, slackMessage);
    console.log('✅ Posted to Slack');
    
    // Start escalation timer (2 hours)
    startEscalationTimer(lead);
  } catch (error) {
    console.error('❌ Slack posting failed:', error.message);
  }
}

// Save to Notion
async function saveToNotion(lead) {
  try {
    const properties = {
      'Name': {
        title: [{ text: { content: lead.name || 'Unnamed Lead' } }]
      },
      'Status': {
        select: { name: 'New Lead' }
      },
      'Address': {
        rich_text: [{ text: { content: lead.address || '' } }]
      },
      'Notes': {
        rich_text: [{ text: { content: lead.notes || '' } }]
      }
    };

    // Add phone if exists
    if (lead.phone) {
      properties['Phone'] = { phone_number: lead.phone };
    }

    // Add email if exists
    if (lead.email) {
      properties['Email'] = { email: lead.email };
    }

    // Add amount if exists (your db uses "Amount" not "Value")
    if (lead.value) {
      properties['Amount'] = {
        rich_text: [{ text: { content: lead.value } }]
      };
    }

    await notion.pages.create({
      parent: { database_id: NOTION_DATABASE_ID },
      properties
    });
    console.log('✅ Saved to Notion');
  } catch (error) {
    console.error('❌ Notion save failed:', error.message);
    console.error('Full error:', error);
  }
}

// Escalation timer - warns if lead not contacted
function startEscalationTimer(lead) {
  const leadId = `${lead.name}-${lead.timestamp}`;
  
  // 15 minute warning
  const warningTimer = setTimeout(async () => {
    await axios.post(SLACK_WEBHOOK, {
      text: `⚠️ @channel LEAD NEEDS ATTENTION: ${lead.name || 'Unnamed'} at ${lead.address || 'Unknown address'} - No claim in 15 minutes!`
    });
  }, 15 * 60 * 1000);
  
  // 2 hour escalation
  const escalationTimer = setTimeout(async () => {
    await axios.post(SLACK_WEBHOOK, {
      text: `🚨 @channel LEAD GOING COLD: ${lead.name || 'Unnamed'} from ${lead.doorKnocker} - 2 HOURS NO CONTACT!\n\nAddress: ${lead.address || 'Unknown'}\nPhone: ${lead.phone || 'Unknown'}`
    });
  }, 2 * 60 * 60 * 1000);
  
  leadTimers.set(leadId, { warningTimer, escalationTimer });
}

// Listen for messages in Telegram group
bot.on('message', async (msg) => {
  // Only process text messages from groups
  if (!msg.text || msg.chat.type === 'private') return;
  
  // Skip if message is too short (probably not a lead)
  if (msg.text.length < 20) return;
  
  console.log('📩 New message received, parsing...');
  
  try {
    const lead = parseLead(msg);
    
    // Must have at least a name or address to be valid
    if (!lead.name && !lead.address) {
      console.log('⏭️ Skipping - not a valid lead format');
      return;
    }
    
    console.log('✅ Valid lead detected:', lead.name || lead.address);
    
    // Process lead in parallel
    await Promise.all([
      postToSlack(lead),
      saveToNotion(lead)
    ]);
    
    // Confirm to Telegram group
    await bot.sendMessage(
      msg.chat.id,
      `✅ Lead captured: ${lead.name || lead.address}\nPosted to Slack & logged in Notion`,
      { reply_to_message_id: msg.message_id }
    );
    
  } catch (error) {
    console.error('❌ Error processing lead:', error);
  }
});

// Health check endpoint for Fly.io
const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;

app.get('/', (req, res) => {
  res.json({ 
    status: 'alive',
    uptime: process.uptime(),
    leads_tracked: leadTimers.size
  });
});

app.listen(PORT, () => {
  console.log(`🤖 Lead Machine Bot is running on port ${PORT}`);
  console.log('👂 Listening for leads in Telegram...');
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('🛑 Shutting down gracefully...');
  bot.stopPolling();
  leadTimers.forEach(({ warningTimer, escalationTimer }) => {
    clearTimeout(warningTimer);
    clearTimeout(escalationTimer);
  });
  process.exit(0);
});