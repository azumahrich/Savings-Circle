// Makes a registered member an admin (and marks them verified).
// Usage: npm run make-admin -- 0241234567
require('dotenv').config();
const { Client } = require('pg');
const { normalizePhone } = require('../lib');

(async () => {
  const phone = normalizePhone(process.argv[2]);
  if (!phone) throw new Error('Give the phone number of a registered member, for example: npm run make-admin -- 0241234567');
  const db = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
  });
  await db.connect();
  const r = await db.query(
    "UPDATE users SET is_admin = TRUE, verified = TRUE, verification_status = 'approved' WHERE phone = $1 RETURNING full_name",
    [phone]);
  await db.end();
  if (!r.rows[0]) throw new Error('No member with that phone number. Sign up in the app first.');
  console.log(r.rows[0].full_name + ' is now an admin. Open /admin.html after logging in.');
})().catch(e => { console.error(e.message); process.exit(1); });
