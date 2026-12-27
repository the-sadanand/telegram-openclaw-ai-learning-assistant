
import 'dotenv/config';
import { Telegraf } from 'telegraf';
import express from 'express';
import cron from 'node-cron';
import fs from 'fs';
import { timingSafeEqual } from 'crypto';
import { initMemory, saveMemory, loadMemory, listMemoryKeys } from './lib/memory.js';
import { queryAI, getAIStatus } from './lib/gemini.js';
import { sendDailyBrief } from './lib/brief.js';
import { withUserLock } from './lib/user-lock.js';
import { sendTelegramLongMessage } from './lib/telegram.js';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OPENCLAW_CONFIG_PATH = process.env.OPENCLAW_CONFIG_PATH || '/app/config/openclaw.json';
const OPENCLAW_MEMORY_PATH = process.env.OPENCLAW_MEMORY_PATH || '/data/memory';
const OPENCLAW_SKILLS_PATH = process.env.OPENCLAW_SKILLS_PATH || './skills';
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const CRON_SECRET = process.env.CRON_SECRET || '';
const IS_RENDER = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);

// Load configuration
let config = {};
try {
  const configContent = fs.readFileSync(OPENCLAW_CONFIG_PATH, 'utf-8');
  config = JSON.parse(configContent);
} catch (error) {
  console.warn(`⚠️  Could not load config from ${OPENCLAW_CONFIG_PATH}: ${error.message}`);
  config = { scheduling: { defaultDailyBriefTime: '21:00' } };
}

if (!TELEGRAM_BOT_TOKEN) {
  console.error('ERROR: TELEGRAM_BOT_TOKEN is not set');
  process.exit(1);
}
if (!process.env.GROQ_API_KEY && !process.env.GEMINI_API_KEY) {
  console.error('ERROR: Set at least one AI provider key: GROQ_API_KEY or GEMINI_API_KEY');
  process.exit(1);
}

if (IS_RENDER) {
  const requiredOnRender = [
    ['RENDER_EXTERNAL_URL', process.env.RENDER_EXTERNAL_URL],
    ['UPSTASH_REDIS_REST_URL', process.env.UPSTASH_REDIS_REST_URL],
    ['UPSTASH_REDIS_REST_TOKEN', process.env.UPSTASH_REDIS_REST_TOKEN],
    ['TELEGRAM_WEBHOOK_SECRET', TELEGRAM_WEBHOOK_SECRET],
    ['CRON_SECRET', CRON_SECRET],
  ];
  const missing = requiredOnRender.filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    console.error('ERROR: Missing required Render environment variables: ' + missing.join(', '));
    process.exit(1);
  }
}

if (CRON_SECRET && !/^[A-Za-z0-9_-]+$/.test(CRON_SECRET)) {
  console.error('ERROR: CRON_SECRET must contain only A-Z, a-z, 0-9, _ or - because it is used in the QStash URL path');
  process.exit(1);
}
if (TELEGRAM_WEBHOOK_SECRET && !/^[A-Za-z0-9_-]+$/.test(TELEGRAM_WEBHOOK_SECRET)) {
  console.error('ERROR: TELEGRAM_WEBHOOK_SECRET must contain only A-Z, a-z, 0-9, _ or -');
  process.exit(1);
}

await initMemory(OPENCLAW_MEMORY_PATH);
const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
const app = express();
app.use(express.json({ limit: '1mb' }));

console.log(`🚀 OpenClaw Learning Assistant v1.0.0`);
console.log(`📱 Telegram Bot Token: ${TELEGRAM_BOT_TOKEN.slice(0, 10)}...`);
console.log(`🤖 AI Primary: ${(process.env.AI_PROVIDER || 'groq').toUpperCase()} | Groq: ${process.env.GROQ_MODEL || 'openai/gpt-oss-120b'} | Gemini fallback: ${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'}`);
console.log(`💾 Memory Path: ${OPENCLAW_MEMORY_PATH}`);
console.log(`📚 Skills Path: ${OPENCLAW_SKILLS_PATH}`);

// ─────────────────────────────────────────────────────────────────
// Telegram Bot Handlers
// ─────────────────────────────────────────────────────────────────

bot.start(async (ctx) => {
  try {
    const userId = ctx.from.id;
    return await withUserLock(userId, async () => {
    const userProfile = await loadMemory(`user:${userId}`) || {};

    if (!userProfile.onboarded) {
      userProfile.editing_field = null;
      const step = Number(userProfile.onboarding_step) || 1;
      userProfile.onboarding_step = step;
      await saveMemory(`user:${userId}`, userProfile);

      if (step === 1) {
        await ctx.reply(
          '👋 Welcome to OpenClaw Learning Assistant!\n\n' +
          'I\'ll help you stay sharp with daily tech briefs and interview questions.\n\n' +
          'Let\'s start with a quick onboarding...\n\n' +
          'What\'s your name?'
        );
      } else if (step === 2) {
        await ctx.reply('What\'s your experience level?\n1. Beginner\n2. Intermediate\n3. Advanced');
      } else if (step === 3) {
        await ctx.reply(
          'What are your main technical interests? (comma-separated)\n' +
          'Example: JavaScript, React, AWS, Kubernetes'
        );
      } else {
        const briefTime = formatBriefTime();
        await ctx.reply(
          'What timezone are you in? (e.g., UTC, EST, PST, IST)\n' +
          `(I\'ll send your daily brief at ${briefTime} your time)`
        );
      }
    } else {
      // Existing user - show profile options
      const briefTime = formatBriefTime();
      const profileInfo = 
        `📋 Your Profile:\n` +
        `👤 Name: ${userProfile.name}\n` +
        `🎯 Level: ${userProfile.level}\n` +
        `📚 Interests: ${userProfile.interests?.join(', ') || 'None set'}\n` +
        `🕐 Timezone: ${userProfile.timezone}\n` +
        `⏰ Brief Time: ${briefTime}\n\n` +
        `What would you like to do?`;
      
      await ctx.reply(profileInfo, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '✏️ Edit Profile', callback_data: 'edit_profile' }],
            [{ text: '🔄 Start Fresh Onboarding', callback_data: 'restart_onboarding' }],
            [{ text: '✅ Keep Current Settings', callback_data: 'keep_settings' }]
          ]
        }
      });
    }
    });
  } catch (error) {
    console.error('Error in start command:', error);
    await ctx.reply('Sorry, an error occurred. Please try again later.').catch(e => {
      console.error('Failed to send error message:', e);
    });
  }
});

bot.on('text', async (ctx, next) => {
  const text = ctx.message.text;

  // Route slash commands before taking the per-user lock. Command handlers
  // such as /brief acquire the same lock and would otherwise deadlock.
  if (text.startsWith('/')) return next();

  try {
    const userId = ctx.from.id;
    return await withUserLock(userId, async () => {
    let userProfile = await loadMemory(`user:${userId}`) || {};

    if (!userProfile.onboarded && !userProfile.onboarding_step) {
      userProfile.onboarding_step = 1;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(
        '👋 Welcome to OpenClaw Learning Assistant!\n\n' +
        'I\'ll help you stay sharp with daily tech briefs and interview questions.\n\n' +
        'What\'s your name?'
      );
      return;
    }

    // Editing sessions expire so an old edit request cannot consume
    // an unrelated message much later.
    if (userProfile.editing_field) {
      const startedAt = Number(userProfile.editing_started_at || 0);
      const editAge = Date.now() - startedAt;
      if (startedAt && editAge > 15 * 60 * 1000) {
        userProfile.editing_field = null;
        userProfile.editing_started_at = null;
        await saveMemory(`user:${userId}`, userProfile);
        await ctx.reply('⌛ Your profile edit session expired. Please use /start to edit your profile again.');
        return;
      }
      return handleProfileEdit(ctx, userId, text, userProfile);
    }

    // Handle onboarding flow
    if (!userProfile.onboarded) {
      return handleOnboarding(ctx, userId, text, userProfile);
    }

    // Regular chat
    await ctx.reply('🤔 ...');
    try {
      const response = await queryAI(
        `Keep your response short and direct. ${text}`
      );
      if (response && response.trim()) {
        await sendTelegramLongMessage(ctx.reply.bind(ctx), response);
      } else {
        await ctx.reply('Sorry, I got an empty response. Try again.');
      }
    } catch (error) {
      console.error('Error querying AI providers:', error.message);
      await ctx.reply('❌ AI service error. Please try again.');
    }
  });
  } catch (error) {
    console.error('Error processing text message:', error);
    try {
      await ctx.reply('❌ Sorry, an error occurred. Please try again.');
    } catch (replyError) {
      console.error('Failed to send error message:', replyError);
    }
  }
});

bot.command('brief', async (ctx) => {
  try {
    const userId = ctx.from.id;
    return await withUserLock(userId, async () => {
    const userProfile = await loadMemory(`user:${userId}`) || {};

    if (!userProfile.onboarded) {
      await ctx.reply('Please complete onboarding first with /start');
      return;
    }

    await ctx.reply('📚 Generating your tech brief...');
    try {
      await sendDailyBrief({ sendMessage: bot.telegram.sendMessage.bind(bot.telegram), userId, userProfile });
      await ctx.reply('✅ Brief sent!');
    } catch (error) {
      console.error('Error generating brief:', error.message);
      await ctx.reply('❌ Error generating brief. Please try again.');
    }
    });
  } catch (error) {
    console.error('Error in brief command:', error);
    await ctx.reply('❌ Sorry, an error occurred. Please try again.');
  }
});

bot.command('status', async (ctx) => {
  try {
    const status = await getAIStatus();
    await ctx.reply(
      '📊 System Status:\n' +
      `✅ Bot: Online\n` +
      `🤖 Active AI: ${status.activeProvider || 'Unavailable'}\n` +
      `⚡ Groq: ${status.groq.ready ? 'Ready' : status.groq.configured ? 'Unavailable' : 'Not configured'} (${status.groq.model})\n` +
      `🔁 Gemini fallback: ${status.gemini.ready ? 'Ready' : status.gemini.configured ? 'Unavailable' : 'Not configured'} (${status.gemini.model})\n` +
      `💾 Memory: OK\n` +
      `Model: ${status.model || 'None'}`
    );
  } catch (error) {
    console.error('AI status check failed:', error.message);
    await ctx.reply('⚠️ AI provider status check failed. Please try again.');
  }
});

// ─────────────────────────────────────────────────────────────────
// Profile Editing Callbacks
// ─────────────────────────────────────────────────────────────────

bot.action('edit_profile', async (ctx) => {
  try {
    const userId = ctx.from.id;
    const userProfile = await loadMemory(`user:${userId}`) || {};
    
    await ctx.reply(
      '✏️ Edit Your Profile\n\n' +
      'Which field would you like to update?',
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: '👤 Name', callback_data: 'edit_name' }],
            [{ text: '🎯 Experience Level', callback_data: 'edit_level' }],
            [{ text: '📚 Interests', callback_data: 'edit_interests' }],
            [{ text: '🕐 Timezone', callback_data: 'edit_timezone' }],
            [{ text: '❌ Cancel', callback_data: 'cancel_edit' }]
          ]
        }
      }
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in edit_profile:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('edit_name', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    userProfile.editing_field = 'name';
    userProfile.editing_started_at = Date.now();
    await saveMemory(`user:${userId}`, userProfile);
    
    await ctx.reply('What\'s your new name?');
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in edit_name:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('edit_level', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    userProfile.editing_field = 'level';
    userProfile.editing_started_at = Date.now();
    await saveMemory(`user:${userId}`, userProfile);
    
    await ctx.reply(
      'What\'s your experience level?\n1. Beginner\n2. Intermediate\n3. Advanced'
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in edit_level:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('edit_interests', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    userProfile.editing_field = 'interests';
    userProfile.editing_started_at = Date.now();
    await saveMemory(`user:${userId}`, userProfile);
    
    await ctx.reply(
      'What are your main technical interests? (comma-separated)\nExample: JavaScript, React, AWS, Kubernetes'
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in edit_interests:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('edit_timezone', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    userProfile.editing_field = 'timezone';
    userProfile.editing_started_at = Date.now();
    await saveMemory(`user:${userId}`, userProfile);
    
    await ctx.reply('What timezone are you in? (e.g., UTC, EST, PST, IST)');
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in edit_timezone:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('restart_onboarding', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    
    userProfile.onboarded = false;
    userProfile.onboarding_step = 1;
    userProfile.editing_field = null;
    await saveMemory(`user:${userId}`, userProfile);
    
    await ctx.reply(
      '🔄 Starting fresh onboarding...\n\n' +
      'What\'s your name?'
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in restart_onboarding:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('keep_settings', async (ctx) => {
  try {
    const userId = ctx.from.id;
    const userProfile = await loadMemory(`user:${userId}`) || {};
    const briefTime = formatBriefTime();
    
    await ctx.reply(
      `✅ All set!\n\n` +
      `Your daily tech brief will arrive at ${briefTime} ${userProfile.timezone} time.\n\n` +
      `Commands:\n` +
      `/brief - Get your brief now\n` +
      `/status - Check system status\n` +
      `/start - Edit profile`
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in keep_settings:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

bot.action('cancel_edit', async (ctx) => {
  try {
    const userId = ctx.from.id;
    let userProfile = await loadMemory(`user:${userId}`) || {};
    userProfile.editing_field = null;
    userProfile.editing_started_at = null;
    await saveMemory(`user:${userId}`, userProfile);
    
    const briefTime = formatBriefTime();
    await ctx.reply(
      `✅ Profile edit cancelled.\n\n` +
      `Your current settings remain unchanged. Your daily brief arrives at ${briefTime}.`
    );
    await ctx.answerCbQuery();
  } catch (error) {
    console.error('Error in cancel_edit:', error);
    await ctx.answerCbQuery('An error occurred. Please try again.');
  }
});

// ─────────────────────────────────────────────────────────────────
// Profile Editing Flow
// ─────────────────────────────────────────────────────────────────

async function handleProfileEdit(ctx, userId, text, userProfile) {
  const field = userProfile.editing_field;

  switch (field) {
    case 'name':
      userProfile.name = text;
      userProfile.editing_field = null;
      userProfile.editing_started_at = null;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(`✅ Name updated to: ${text}`);
      await showEditMenu(ctx);
      break;

    case 'level':
      const levels = { '1': 'beginner', '2': 'intermediate', '3': 'advanced' };
      const trimmedLevel = text.trim().toLowerCase();
      
      if (!levels[trimmedLevel]) {
        await ctx.reply('❌ Please select 1 (Beginner), 2 (Intermediate), or 3 (Advanced)');
        return;
      }
      
      userProfile.level = levels[trimmedLevel];
      userProfile.editing_field = null;
      userProfile.editing_started_at = null;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(`✅ Experience level updated to: ${userProfile.level}`);
      await showEditMenu(ctx);
      break;

    case 'interests':
      userProfile.interests = text.split(',').map(i => i.trim()).filter(Boolean);
      if (!userProfile.interests.length) {
        await ctx.reply('Please enter at least one technical interest.');
        return;
      }
      userProfile.editing_field = null;
      userProfile.editing_started_at = null;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(`✅ Interests updated to: ${userProfile.interests.join(', ')}`);
      await showEditMenu(ctx);
      break;

    case 'timezone':
      const timezone = normalizeTimezone(text, null);
      if (!timezone) {
        await ctx.reply('Please enter a valid timezone, for example IST, Asia/Kolkata, UTC, or America/New_York.');
        return;
      }
      userProfile.timezone = timezone;
      userProfile.editing_field = null;
      userProfile.editing_started_at = null;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(`✅ Timezone updated to: ${userProfile.timezone}`);
      await showEditMenu(ctx);
      break;

    default:
      await ctx.reply('❌ Unknown edit field');
  }
}

async function showEditMenu(ctx) {
  await ctx.reply('What else would you like to edit?', {
    reply_markup: {
      inline_keyboard: [
        [{ text: '👤 Name', callback_data: 'edit_name' }],
        [{ text: '🎯 Experience Level', callback_data: 'edit_level' }],
        [{ text: '📚 Interests', callback_data: 'edit_interests' }],
        [{ text: '🕐 Timezone', callback_data: 'edit_timezone' }],
        [{ text: '✅ Done', callback_data: 'keep_settings' }]
      ]
    }
  });
}

// ─────────────────────────────────────────────────────────────────
// Onboarding Flow
// ─────────────────────────────────────────────────────────────────

async function handleOnboarding(ctx, userId, text, userProfile) {
  const step = userProfile.onboarding_step || 1;

  switch (step) {
    case 1:
      // Get name
      userProfile.name = text;
      userProfile.onboarding_step = 2;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(`Nice to meet you, ${text}! 😊\n\nWhat's your experience level?\n1. Beginner\n2. Intermediate\n3. Advanced`);
      break;

    case 2:
      // Get level
      const levels = { '1': 'beginner', '2': 'intermediate', '3': 'advanced' };
      const trimmedLevel = text.trim().toLowerCase();
      
      if (!levels[trimmedLevel]) {
        await ctx.reply('❌ Please select 1 (Beginner), 2 (Intermediate), or 3 (Advanced)');
        return;
      }
      
      userProfile.level = levels[trimmedLevel];
      userProfile.onboarding_step = 3;
      await saveMemory(`user:${userId}`, userProfile);
      await ctx.reply(
        `${userProfile.level.toUpperCase()} level, got it! 🎯\n\n` +
        `What are your main technical interests? (comma-separated)\n` +
        `Example: JavaScript, React, AWS, Kubernetes`
      );
      break;

    case 3:
      // Get interests
      userProfile.interests = text.split(',').map(i => i.trim()).filter(Boolean);
      if (!userProfile.interests.length) {
        await ctx.reply('Please enter at least one technical interest.');
        return;
      }
      userProfile.onboarding_step = 4;
      await saveMemory(`user:${userId}`, userProfile);
      const briefTime = formatBriefTime();
      await ctx.reply(
        `Great! Your interests: ${userProfile.interests.join(', ')} 🚀\n\n`
        `What timezone are you in? (e.g., UTC, EST, PST, IST)\n` +
        `(I'll send your daily brief at ${briefTime} your time)`
      );
      break;

    case 4:
      // Get timezone
      const timezone = normalizeTimezone(text, null);
      if (!timezone) {
        await ctx.reply('Please enter a valid timezone, for example IST, Asia/Kolkata, UTC, or America/New_York.');
        return;
      }
      userProfile.timezone = timezone;
      userProfile.onboarded = true;
      userProfile.created_at = new Date().toISOString();
      await saveMemory(`user:${userId}`, userProfile);
      const completedBriefTime = formatBriefTime();
      await ctx.reply(
        `🎉 Onboarding complete, ${userProfile.name}!\n\n`
        `You're all set! Your daily tech brief will arrive at ${completedBriefTime} ${userProfile.timezone} time.\n\n` +
        `Commands:\n` +
        `/brief - Get your brief now\n` +
        `/status - Check system status\n` +
        `/start - Edit profile`
      );
      break;
  }
}

// ─────────────────────────────────────────────────────────────────
// Daily Brief Generation
// ─────────────────────────────────────────────────────────────────

function secretsMatch(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string' || !expected || !received) {
    return false;
  }
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);
  return expectedBuffer.length === receivedBuffer.length &&
    timingSafeEqual(expectedBuffer, receivedBuffer);
}

function getDailyBriefTime() {
  const timeStr = process.env.DAILY_BRIEF_TIME || config?.scheduling?.defaultDailyBriefTime || '21:00';
  const match = /^([0-9]|[01]\d|2[0-3]):([0-5]\d)$/.exec(String(timeStr).trim());
  if (!match) {
    console.warn('⚠️ Invalid DAILY_BRIEF_TIME "' + timeStr + '". Use HH:MM (24-hour). Using 21:00.');
    return [21, 0];
  }
  return [Number(match[1]), Number(match[2])];
}

function formatBriefTime() {
  const [hours, minutes] = getDailyBriefTime();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHours = hours % 12 || 12;
  const displayMinutes = minutes > 0 ? ':' + minutes.toString().padStart(2, '0') : '';
  return displayHours + displayMinutes + ' ' + ampm;
}

// ─────────────────────────────────────────────────────────────────
// Cron Scheduling
// ─────────────────────────────────────────────────────────────────

function normalizeTimezone(value, fallback = 'UTC') {
  const input = value.trim();
  const aliases = {
    IST: 'Asia/Kolkata', UTC: 'UTC', GMT: 'UTC',
    EST: 'America/New_York', EDT: 'America/New_York',
    CST: 'America/Chicago', CDT: 'America/Chicago',
    MST: 'America/Denver', MDT: 'America/Denver',
    PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles',
  };
  const timezone = aliases[input.toUpperCase()] || input;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    return timezone;
  } catch {
    return fallback;
  }
}

function getLocalTime(timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23',
  }).formatToParts(new Date());
  const result = {};
  for (const part of parts) if (part.type !== 'literal') result[part.type] = part.value;
  return {
    date: result.year + '-' + result.month + '-' + result.day,
    minutes: Number(result.hour) * 60 + Number(result.minute),
  };
}

let briefRunInProgress = false;

async function runDueBriefs() {
  if (briefRunInProgress) {
    console.log('⏭️ Brief run already in progress; skipping overlapping trigger.');
    return;
  }

  briefRunInProgress = true;
  try {
    const [targetHour, targetMinute] = getDailyBriefTime();
    const targetMinutes = targetHour * 60 + targetMinute;
    const keys = await listMemoryKeys();

    for (const key of keys) {
      if (!key.startsWith('user:')) continue;
      const userId = Number(key.slice(5));
      const userProfile = await loadMemory(key);
      if (!userProfile?.onboarded) continue;

      const timezone = normalizeTimezone(userProfile.timezone || 'UTC');
      const local = getLocalTime(timezone);
      // Once today's target time has passed, send today's brief.
      // This gives QStash/node-cron a full catch-up window instead of
      // dropping the brief after an arbitrary 15-minute cutoff.
      if (local.minutes < targetMinutes) continue;
      const briefDate = local.date;

      await withUserLock(userId, async () => {
        const freshProfile = await loadMemory(key);
        if (!freshProfile?.onboarded || freshProfile.last_brief_date === briefDate) return;

        try {
          await sendDailyBrief({
            sendMessage: bot.telegram.sendMessage.bind(bot.telegram),
            userId,
            userProfile: freshProfile
          });

          const latestProfile = await loadMemory(key);
          if (latestProfile?.onboarded && latestProfile.last_brief_date !== briefDate) {
            latestProfile.last_brief_date = briefDate;
            await saveMemory(key, latestProfile);
          }
          console.log('✅ Scheduled brief sent to ' + userId + ' (' + timezone + ')');
        } catch (error) {
          console.error('❌ Failed scheduled brief for ' + userId + ':', error.message);
        }
      });
    }
  } finally {
    briefRunInProgress = false;
  }
}

// QStash is the production scheduler on Render. Keep node-cron for local development only.
if (!IS_RENDER) {
  cron.schedule('*/5 * * * *', runDueBriefs);
}
const WEBHOOK_PATH = '/telegram/webhook';

app.post(WEBHOOK_PATH, async (req, res) => {
  if (TELEGRAM_WEBHOOK_SECRET &&
      !secretsMatch(TELEGRAM_WEBHOOK_SECRET, req.get('X-Telegram-Bot-Api-Secret-Token') || '')) {
    return res.status(401).send('Unauthorized');
  }

  if (!req.body || typeof req.body !== 'object' || !Number.isInteger(req.body.update_id)) {
    return res.status(400).json({ error: 'Invalid Telegram update payload' });
  }

  try {
    // Complete the update before acknowledging it so Telegram can retry failures.
    await bot.handleUpdate(req.body);
    return res.sendStatus(200);
  } catch (error) {
    console.error('❌ Telegram webhook processing failed:', error);
    return res.status(500).send('Webhook processing failed');
  }
});
// ─────────────────────────────────────────────────────────────────
// Express API
// ─────────────────────────────────────────────────────────────────

app.post('/api/cron/daily/:secret', async (req, res) => {
  if (!secretsMatch(CRON_SECRET, req.params.secret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    await runDueBriefs();
    res.json({ ok: true });
  } catch (error) {
    console.error('Scheduled job failed:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0' });
});

app.get('/api/status', async (req, res) => {
  try {
    const status = await getAIStatus();
    res.json({
      bot: 'online',
      ai: status.ready ? 'ready' : 'unavailable',
      activeProvider: status.activeProvider,
      model: status.model,
      providers: { groq: status.groq, gemini: status.gemini }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────
// Startup
// ─────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT) || 3000;
const server = app.listen(PORT, '0.0.0.0', async () => {
  console.log('🌐 API server listening on port ' + PORT);

  if (IS_RENDER && process.env.RENDER_EXTERNAL_URL) {
    if (TELEGRAM_WEBHOOK_SECRET && !/^[A-Za-z0-9_-]+$/.test(TELEGRAM_WEBHOOK_SECRET)) {
      console.error('❌ TELEGRAM_WEBHOOK_SECRET must contain only A-Z, a-z, 0-9, _ or -');
      process.exit(1);
    }
    const webhookUrl = process.env.RENDER_EXTERNAL_URL + WEBHOOK_PATH;
    const webhookOptions = TELEGRAM_WEBHOOK_SECRET ? { secret_token: TELEGRAM_WEBHOOK_SECRET } : {};
    try {
      await bot.telegram.setWebhook(webhookUrl, webhookOptions);
      console.log('✅ Telegram webhook configured');
      const webhookInfo = await bot.telegram.getWebhookInfo();
      console.log('🔎 Telegram webhook info:', JSON.stringify({
        url: webhookInfo.url,
        pending_update_count: webhookInfo.pending_update_count,
        last_error_date: webhookInfo.last_error_date,
        last_error_message: webhookInfo.last_error_message
      }));
    } catch (error) {
      console.error('❌ Failed to configure Telegram webhook:', error.message);
      process.exit(1);
    }
  } else {
    try {
      await bot.telegram.deleteWebhook({ drop_pending_updates: false });
      await bot.launch({ polling: { interval: 300, timeout: 30 } });
      console.log('✅ Telegram bot polling started');
    } catch (error) {
      console.error('❌ Failed to start Telegram polling:', error.message);
    }
  }
});
// ─────────────────────────────────────────────────────────────────
// Global Error Handlers
// ─────────────────────────────────────────────────────────────────

// Handle bot errors
bot.catch((err, ctx) => {
  console.error('❌ Bot Error:', err);
  console.error('❌ Bot update:', ctx?.update ? JSON.stringify(ctx.update) : 'none');
  if (ctx && ctx.chat) {
    ctx.reply('Sorry, something went wrong. Please try again later.').catch(e => {
      console.error('Failed to send error message:', e);
    });
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error);
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
});

// Graceful shutdown
const isWebhookMode = IS_RENDER;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('🛑 Shutting down...');
  if (!isWebhookMode) bot.stop(signal);
  await new Promise(resolve => server.close(() => resolve()));
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

export { bot, app };
