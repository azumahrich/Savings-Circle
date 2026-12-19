# Savings Circle

A rotating savings (susu) app built from the *Rotating Savings App Specification*. Members sign up and verify their Ghana Card. They choose a contribution amount and a weekly or monthly round, and are placed in a 10-member group at that amount. They pick a slot and pay a sliding security deposit (50% / 40% / 30% / 20% of the pot). Each round one member receives the pot through MTN MoMo.

Node.js + Express + PostgreSQL backend. Plain HTML/JS screens that install on phones as an app (PWA).

## Files

| File | What it does |
|---|---|
| `schema.sql` | The six tables from the spec, with the part 4 columns and a `notifications` table |
| `server.js` | API: sign-up, login, ID check, group matching, slots, payments, dashboards, admin |
| `momo.js` | MTN MoMo Collection (request to pay) and Disbursement (transfer), plus a mock mode |
| `jobs.js` | Hourly engine: confirm payments, start groups, reminders, late/missed, payouts, refunds |
| `lib.js` | Deposit rates, phone formatting, notifications |
| `public/index.html` | Member app: sign up, ID check, join, slot choice, deposit, dashboard, history, alerts, help |
| `public/admin.html` | Admin: approve Ghana Cards, see failed payouts, shortfalls and groups, run jobs |
| `public/terms.html` | **Draft** terms outline for a lawyer to complete |
| `public/manifest.json`, `sw.js`, icons | Makes it installable ("Add to home screen") |
| `render.yaml` | Render Blueprint: creates the web service and database in one step |
| `scripts/run-jobs.js` | Runs the background jobs once (`npm run jobs`) |
| `tests/full-cycle.test.js` | Runs a whole 10-member, 10-round cycle and checks every cedi |

## Run it on your computer

You need Node.js 18 or newer and PostgreSQL.

```bash
npm install
cp .env.example .env          # then edit .env: DATABASE_URL and JWT_SECRET
createdb savings              # or create the database in pgAdmin
npm start                     # creates the tables on first start
```

Open http://localhost:3000. Then:

1. Sign up in the app with your own number.
2. Make yourself admin: `npm run make-admin -- 0241234567`
3. Log in again. On the Help tab, **Open admin page**, where you approve members' Ghana Cards.

With `MOMO_ENV=mock` (the default) no money moves and every payment succeeds. A yellow "Test mode" banner shows on every screen.

### Run the full test

This **wipes the database**, so use a separate test database. Start the server with `MOMO_ENV=mock`, then:

```bash
TEST_RESET=1 npm test
```

It signs up 10 members, verifies them, fills a group and pays the deposits. It then runs all 10 rounds, with one member missing round 2 so the deposit covers it. Finally it checks that every pot was GHS 1,000, that refunds were correct (that member got GHS 100 less), and that money in equals money out.

## What I changed or added to the spec's code

Bugs fixed:
- **Payouts were recorded as `pending` forever.** `momo.js` now has `payoutStatus`, and the jobs confirm payouts and refunds, not only collections.
- **A failed refund was never retried**, because the group was already marked finished. Refunds are now a separate step that retries up to 3 times, then flags the admin.
- **The pay-deposit insert didn't save `membership_id`**, so a paid deposit never became `held` and no group could start. Fixed as the spec's part 4 note says.
- **Postgres returns BIGINT money as text.** Money is now read as numbers, so comparisons and sums are safe.
- **Joining twice at the same amount crashed** on the unique constraint. Matching now skips groups you are already in.
- **Preview and join could pick different groups.** The preview's group is now passed to join.
- **Two copies of the jobs could pay a round twice.** A database lock stops that, and a round with a payout in flight is skipped.
- Double-tapping Pay no longer sends two MoMo requests.
- A payment approved just after the grace period ran out now gives the deposit back.

Rules from the spec that had no code:
- Ghana Card number and photo upload, with an admin approval screen. Photos are stored in the database (never in `public`), so they survive restarts on hosts like Render.
- Changing slot or leaving before the deposit is paid. The deposit is recalculated for the new slot.
- Reminders two days before the due date. Notices for late payments, missed payments (with the deposit used and what's left), payouts, group start and refunds.
- Group dashboard showing who is paid this round and who has paid, plus the payout schedule and payout/refund history.
- Terms must be accepted at sign-up (time is saved).
- Phone numbers are stored in MoMo format (233…), so `024…`, `+233…` and `233…` all work.

Decisions I made where the spec left them open (easy to change):
- **Unpaid slots are released after 48 hours** (`DEPOSIT_WINDOW_HOURS`). Otherwise one person could block a group forever.
- **Slots can change only before the deposit is paid**, because the deposit depends on the slot.
- **Missing more than your deposit:** the difference is taken from your payout if it hasn't been made yet, and the admin is alerted. If the member was already paid, the operator covers the gap. Write your recovery process into the terms.
- Months are 30 days (as in the spec).
- Notifications are in-app. SMS needs a provider (for example Hubtel or Arkesel) plugged into `notify()` in `lib.js`.
- Login is password only. The spec's optional SMS one-time code needs the same SMS provider.
- 5 wrong passwords lock that number for 15 minutes.

## Host it on Render

1. Put this folder in a **private** GitHub repository. On github.com: New repository → Private → "uploading an existing file", then drag in everything from the unzipped folder.
2. On render.com, sign in with GitHub, then **New → Blueprint** and pick the repository. Render reads `render.yaml` and creates the `savings-circle` web service and the `savings-db` database. It asks for the support phone and email. Leave the MoMo keys blank for now.
3. Wait for the deploy to finish (a few minutes). Open the `https://savings-circle-xxxx.onrender.com` address it shows. The tables are created automatically on first start.
4. Sign up in the app. In Render, open the web service → **Shell** and run `npm run make-admin -- 0241234567` with your number. (Shell needs a paid service. On the free plan, open the database → Connect → use the external URL from your own computer: `DATABASE_SSL=true DATABASE_URL="<external url>" npm run make-admin -- 0241234567`.)

### Keep the jobs running

The jobs (confirming payments, payouts, refunds) run inside the web server every hour. **Render's free web service sleeps after 15 minutes without visitors, and while it sleeps the jobs stop.** Two fixes:

- **Free:** at cron-job.org, create a job that sends `POST https://<your-app>.onrender.com/jobs/run` every hour, with a header `X-Jobs-Secret` set to the `JOBS_SECRET` value from the Render service's Environment tab. Each call wakes the server and runs the jobs.
- **Paid (recommended for real money):** change the web service to a paid instance in Render. It then never sleeps.

### Free plan limits to know

- The free database **expires 30 days after it is created** and is deleted 14 days later. Upgrade it to a paid plan (which also adds backups) before real members join.
- The first visit after the app has slept takes about a minute to load.
- Add your own domain under the web service's Settings → Custom Domains. Render provides HTTPS automatically.

## Before real money goes through it

1. **Bank of Ghana and MTN:** confirm whether holding pooled deposits needs a licence or a partner (spec section 6). This is the biggest item.
2. **Lawyer:** complete `public/terms.html` (penalties, fees, data protection under Act 843, disputes).
3. **MTN sandbox:** create Collection and Disbursement API users and keys at momodeveloper.mtn.com and set `MOMO_ENV=sandbox`. Test every step with MTN's test numbers. Check each endpoint against MTN's current docs; the code follows their published shape but hasn't been run against MTN.
4. **Go live:** paid Render web service and database (see above). Add the MoMo keys in the Render Environment tab, set `MOMO_ENV` to the live environment MTN gives you, and set `MOMO_BASE_URL` to MTN's live address.
5. Keep the Disbursement wallet funded. Payouts fail if it is empty, and failed payouts appear on the admin page for you to check with MTN before retrying.
6. Run a single server instance at first. Login lockouts are kept in memory; the jobs themselves are already safe across servers.
