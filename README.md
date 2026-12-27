# OpenClaw AI Learning Assistant

A Telegram-based AI learning assistant built with Node.js, Telegraf, Groq, optional Gemini fallback, DuckDuckGo search, and persistent memory.

## AI provider architecture

Groq is the default primary inference provider. If a Groq request fails after a retry, the application automatically tries Gemini when `GEMINI_API_KEY` is configured. You can run Groq alone or keep both keys for provider resilience.

- Groq API: OpenAI-compatible chat completions endpoint.
- Default Groq model: `openai/gpt-oss-120b`.
- Gemini fallback: `gemini-3.5-flash-lite` by default.
- Set `AI_PROVIDER=gemini` to reverse the priority.
- At least one of `GROQ_API_KEY` or `GEMINI_API_KEY` is required.

## Features

- Telegram onboarding for name, level, interests, and timezone
- AI-powered direct questions and answers
- `/brief` for an on-demand learning brief
- Daily technical tidbits and interview questions
- Fresh web search before daily briefs
- Per-user timezone-aware daily scheduling
- Upstash Redis memory for cloud deployment
- Local file memory fallback for development
- Telegram webhook support for Render
- Health and provider status endpoints

## Environment variables

Copy `.env.example` to `.env` for local development.

```env
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
AI_PROVIDER=groq
GROQ_API_KEY=your_groq_api_key
GROQ_MODEL=openai/gpt-oss-120b
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
AI_TIMEOUT_MS=60000
DAILY_BRIEF_TIME=21:00
UPSTASH_REDIS_REST_URL=your_upstash_redis_rest_url
UPSTASH_REDIS_REST_TOKEN=your_upstash_redis_rest_token
TELEGRAM_WEBHOOK_SECRET=your_webhook_secret
CRON_SECRET=your_cron_secret
```

Gemini is optional. If you omit `GEMINI_API_KEY`, the bot still works with Groq but has no secondary provider. Never commit real tokens or API keys.

## Local Docker setup

Requirements: Docker Desktop, a Telegram bot token, and at least one AI provider API key.

```bash
cp .env.example .env
docker compose up -d --build
docker compose logs -f openclaw
```

The local container uses Telegram polling. If Upstash variables are not configured, memory is stored in `/data/memory`.

Health check: `http://localhost:3000/health`

## Local Node.js setup

```bash
npm install
npm start
```

Manual daily brief: `npm run trigger-brief`

## Render deployment

Use the included `render.yaml` or create a Docker Web Service manually. Configure:

- `TELEGRAM_BOT_TOKEN`
- `GROQ_API_KEY` (primary)
- `GROQ_MODEL=openai/gpt-oss-120b` (optional; this is the default)
- `GEMINI_API_KEY` (optional fallback)
- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `CRON_SECRET`

On Render, the application automatically uses `RENDER_EXTERNAL_URL` to register the Telegram webhook. Render Free services can sleep when idle. Use Upstash QStash to call `POST /api/cron/daily/<CRON_SECRET>` every five minutes.

See [RENDER_SETUP.md](RENDER_SETUP.md) for the complete deployment procedure.

## API endpoints

| Endpoint | Purpose |
|---|---|
| `GET /health` | Basic health check |
| `GET /api/status` | Bot and configured AI provider status |
| `POST /api/cron/daily/<secret>` | Scheduled brief runner |

## Telegram commands

- `/start` — start or edit onboarding
- `/brief` — send a brief immediately
- `/status` — check Groq and Gemini provider status

## Project structure

```text
app.js                  Telegram bot + HTTP server
cli.js                  Manual brief trigger
lib/gemini.js           AI provider adapter (Groq + Gemini fallback)
lib/brief.js            Daily brief service
lib/generation.js       Tidbits/questions generation
lib/memory.js           Redis/file memory abstraction
lib/search.js           DuckDuckGo search + content fetching
lib/skills.js           Markdown skill loader
skills/                  SKILL.md definitions
config/                  Application configuration
Dockerfile              Production container
docker-compose.yml      Local Docker setup
render.yaml             Render deployment blueprint
RENDER_SETUP.md         Render deployment guide
```

## Operational notes

- Groq and Gemini credentials belong in environment variables only.
- Provider status checks are available through `/status` and `GET /api/status`.
- Render Free web services have ephemeral local files, so production memory should use Upstash Redis.
- Telegram uses polling locally and webhooks on Render.
- On Render, QStash is the scheduler; local development uses node-cron.
- The application can run with Groq alone; Gemini is only used as a fallback when its key is configured.
