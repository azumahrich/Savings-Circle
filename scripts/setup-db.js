// Creates the tables. Safe to run more than once.
// Usage: npm run setup-db
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

(async () => {
  const db = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
  });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8'));
  await db.end();
  console.log('Database ready.');
})().catch(e => { console.error(e.message); process.exit(1); });
