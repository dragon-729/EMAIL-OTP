# Keyline: Email OTP API
## Setup
1. Supabase: new project, run `backend/schema.sql` in the SQL Editor, copy the session pooler URI.
2. Brevo: verify a sender, create an API key (free plan has a daily send limit).
3. GitHub: push this folder.
4. Render: Web Service, root `backend`, build `npm install`, start `npm start`, add variables from `.env.example`.
5. Put your Render URL in `netlify.toml`, push, then import the repo in Netlify.

## Notes
- Render free blocks SMTP ports 25/465/587, so use `MAIL_PROVIDER=brevo` (HTTPS). Free instances also sleep when idle.
- Netlify hosts only the frontend.
- Limits: 30 req/min and 300/day per developer, 5 codes/hour per recipient, 30 s cooldown.

## Not built yet
Admin panel, password reset, account settings, log filters, automated tests, PHP/Kotlin docs, light theme, Redis, React/TypeScript.
Old rows in rate_limits, logs, otps and sessions need periodic cleanup.
