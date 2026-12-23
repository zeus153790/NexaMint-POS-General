# Zeus-only ops checklist (prepared 2026-12-23, Batch C)

These three items need Zeus himself (GitHub web UI, a signup, and real
wallet apps). Nothing here is applied automatically.

## 1. Apply the S4 CI workflow (5 minutes, GitHub web UI)

Muse's GitHub access cannot edit workflow files (403), so this one is
yours, bro. The refreshed file is `docs/ci-workflow-s4.yml` in this repo.
It adds, on top of today's CI: demo-data-absence check on the production
build, a weekly dependency audit, and a migration-replay job that
replays every Supabase migration on a throwaway Postgres and runs the
executed money-chain + Batch C e2e SQL. The replay job starts
non-blocking (`continue-on-error: true`).

Steps:

1. Open github.com → `zeus153790/NexaMint-POS-General` → branch `main`.
2. Open `docs/ci-workflow-s4.yml`, click the copy-raw button (or select
   all and copy). Skip the first comment block if you like — harmless
   either way.
3. Go to `.github/workflows/ci.yml` → pencil (Edit) icon.
4. Select all, delete, paste the S4 content.
5. Commit directly to `main` with message:
   `ci: S4 demo-absence check, weekly audit, migration replay`
   (workflow file only; no app code changes, so no deploy risk).
6. Open the Actions tab and watch the run: `build-test` must be green;
   `migration-replay` may be red at first (stub gaps) without blocking.
7. After `migration-replay` is green on main for a few merges, edit
   `.github/workflows/ci.yml` again and delete the
   `continue-on-error: true` line so replay becomes a required gate.
8. Tell ZeusJr the run result (or send a screenshot) so PROGRESS.md can
   record S4 as applied.

## 2. Free uptime monitor (10 minutes, your signup)

Goal: know within minutes if `pos.threepoints.tech` or the Supabase
project goes down, instead of hearing it from a shop.

Recommended free tier: UptimeRobot (free: 50 monitors, 5-minute checks)
or Better Stack free tier. Either is fine; do not pay.

Setup (UptimeRobot wording; Better Stack is equivalent):

1. Sign up at uptimerobot.com with your email, verify the account.
2. Add monitor 1 — type: HTTP(s); friendly name: `NexaMint POS`;
   URL: `https://pos.threepoints.tech`; interval: 5 minutes.
   If keyword monitoring is offered on your plan, keyword: `NexaMint`
   (alert when keyword missing). Otherwise plain status-200 is fine.
3. Add monitor 2 — type: HTTP(s); friendly name: `Supabase project`;
   URL: your Supabase project URL from the Supabase dashboard
   (Settings → API → Project URL), with `/auth/v1/health` appended;
   interval: 5 minutes. A 200/401 response both mean "alive"; alert on
   timeout/5xx only if the tool lets you choose accepted status codes —
   accept 200 and 401.
4. Alert contacts: your email first; add Telegram integration later if
   you want phone pushes (UptimeRobot supports Telegram alerts).
5. Send yourself a test alert from the dashboard to prove delivery.
6. Tell ZeusJr which service + monitor names you created (no password)
   so it is recorded in PROGRESS.md.

Note: free monitors check from outside Myanmar; a Myanmar-only ISP
outage will not show. That is acceptable for a pilot.

## 3. Wallet QR real-app scan test (15 minutes, your phone)

The POS shows wallet QR codes (KBZPay / WavePay / MMQR). Only a real
wallet app can prove the QR payload is scannable and pre-fills the
right amount. Do NOT complete a payment unless you intentionally send
yourself a tiny amount (e.g. 100 Ks) — cancelling at the confirm
screen is a pass.

For each app you have (KBZPay, WavePay, and one MMQR-capable bank app),
test four combinations and note pass/fail:

| # | Amount | QR shown on | Pass = |
|---|--------|-------------|--------|
| 1 | Exact total (e.g. 2,500 Ks) | Phone/laptop screen | App opens, recipient = your account, amount pre-filled 2,500 |
| 2 | Custom amount (type a different amount in POS) | Screen | App pre-fills the custom amount, not the total |
| 3 | Exact total | Printed 58mm receipt | Camera scans printed QR, amount pre-filled |
| 4 | Custom amount | Printed 58mm receipt | Camera scans, custom amount pre-filled |

Steps per combination:

1. In the POS (owner or manager session), add an item, tap Pay, choose
   the wallet method, and show the QR (screen) or print the receipt
   with QR (58mm) — printing only after your explicit confirm, as usual.
2. Open the wallet app on your phone → Scan → point at the QR.
3. Check three things before touching confirm: recipient name/number is
   yours, amount matches the table above, currency is Ks.
4. Cancel/back out. Record pass/fail per app + combination.
5. If any combination fails (won't scan, wrong amount, wrong
   recipient), screenshot the POS QR screen and the wallet app screen
   and send both to ZeusJr — that is a release blocker for wallet
   payments at a pilot shop.
6. Send ZeusJr the filled pass/fail list so it lands in PROGRESS.md.

## Also pending (not in this file)

- Live DB migrations Batch A → B → C, in that order, via the Supabase
  SQL editor (parent/Zeus browser step). Preflight/test/rollback SQL
  ships with each batch under `supabase/tests/`.
- Backup/restore: deferred by Zeus's decision — not forgotten, not in
  Batch C.
