// Runs the background jobs once and exits. Use it as a Render Cron Job command
// (or any scheduler) so payments, payouts and refunds keep moving while the web server sleeps.
// Usage: npm run jobs
require('dotenv').config();
const { Pool, types } = require('pg');
const { runAll } = require('../jobs');
types.setTypeParser(20, v => parseInt(v, 10));

(async () => {
  const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
  });
  const r = await runAll(db);
  console.log(r.skipped ? 'Jobs already running elsewhere; skipped.' : 'Jobs finished.');
  await db.end();
})().catch(e => { console.error(e.message); process.exit(1); });
