# Observability (Batch S2) — error beacon + free uptime monitoring

Goal: Zeus learns about a broken deploy or a paused Supabase project from an
alert, not from an angry shop phone call. Everything here is free-tier; no
paid signup has been made. The one manual step left for Zeus is creating a
free uptime-monitor account (section 2).

## 1. Client error beacon (already in code)

- `src/services/errorBeacon.ts` installs `window` `error` +
  `unhandledrejection` handlers at bootstrap, and `PanelErrorBoundary`
  reports panel crashes. Reports go to the `report_client_error` Supabase
  RPC (migration `20261220000001_trust_visibility_audit_observability.sql`)
  and land in `public.client_error_reports`.
- No CSP change was needed: `vercel.json` already allows
  `connect-src 'self' https://*.supabase.co wss://*.supabase.co`, and the
  beacon uses the existing Supabase client. Verified 2026-12-20.
- Privacy: no PII/secrets columns exist. The client strips emails,
  phone-like digit runs, JWT-shaped tokens and URL query strings, sends
  only the page path, and truncates message (500) / stack (4000).
- Flood protection: client dedupe (same fingerprint 60s) + 10/min cap;
  server dedupe into `occurrence_count` (5 min), per-fingerprint and
  global rate limits, hard size caps in SQL.
- Fail-silent: offline terminals, demo mode, and pre-migration databases
  (RPC missing) all swallow reporting errors. Selling never blocks on it.
- Reading reports: owner **Activity → App errors** tab (own shop), or SQL:
  `select * from public.client_error_reports order by last_seen_at desc limit 50;`
  Rows with `store_id is null` are pre-login/platform-level and readable
  via `list_client_error_reports(null)` by the platform admin only.
- Retention (manual, monthly is plenty): delete old rows in the SQL editor,
  e.g. `delete from public.client_error_reports where last_seen_at < now() - interval '90 days';`
  Same for `pos_audit_log` if it ever grows large — but audit history is
  evidence; export before deleting, and prefer keeping at least a year.

## 2. Uptime monitor — Zeus manual setup (free, ~10 minutes)

Pick ONE. Recommended: **UptimeRobot** free plan (50 monitors, 5-minute
interval, email alerts; Telegram via webhook on free tier through their
"alert contacts" if available on your account, otherwise email is enough).

1. Sign up at uptimerobot.com with the email you actually read.
2. Add monitor type **HTTP(s)**:
   - Friendly name: `NexaMint General POS`
   - URL: `https://pos.threepoints.tech`
   - Interval: 5 minutes.
3. Add a second HTTP(s) monitor for the backend so a paused Supabase
   project alerts separately from a frontend outage:
   - Friendly name: `NexaMint Supabase`
   - URL: your project URL from Supabase Dashboard → Settings → API
     (looks like `https://<project-ref>.supabase.co`). A bare GET may
     return 404/401 — that still proves the project is awake; if the
     monitor insists on 200, use keyword monitoring on the POS URL
     instead and rely on monitor 1 + the error beacon.
4. Alert contacts: add your email; confirm the verification mail.
5. Optional Telegram alerts: create/reuse a Telegram bot via @BotFather,
   get your chat id (message the bot, then open
   `https://api.telegram.org/bot<TOKEN>/getUpdates`), and add a webhook
   alert contact pointing at
   `https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<CHAT_ID>&text=POS+DOWN`
   if your plan supports webhooks. Never commit the bot token to the repo.
6. Test it: pause/resume a monitor or temporarily point a third monitor at
   a dead URL and confirm the alert arrives, then delete the test monitor.

Alternatives if UptimeRobot changes its free tier: Better Stack (free
uptime tier), cron-job.org (free scheduled HTTP checks with email alerts),
or a GitHub Actions scheduled workflow that curls the POS URL and fails
loudly (free for public repos; notifications go to your GitHub email).
GitHub Actions schedules can be delayed and are disabled on inactive
forks, so treat it as a backup, not the primary monitor.

## 3. What to check when an alert fires

1. Open `https://pos.threepoints.tech` — does the lock screen load?
2. Supabase Dashboard → project status (paused free projects need a manual
   "Restore project" click; that is the most likely 9am failure).
3. Owner Activity → App errors for fresh crash reports from shops.
4. Vercel Dashboard → latest deployment status if the frontend is down.
