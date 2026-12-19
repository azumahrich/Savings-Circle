// server.js — Savings Circle API and web screens (parts 2, 3, 4 and 5 of the spec).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { Pool, types } = require('pg');
const momo = require('./momo');
const { depositFor, normalizePhone, cedis, notify } = require('./lib');
const { startJobs, runAll } = require('./jobs');

// Money columns are BIGINT. Read them as numbers (safe far beyond any realistic pot).
types.setTypeParser(20, v => parseInt(v, 10));

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET in .env to a long random string (32+ characters).');
  process.exit(1);
}

const GROUP_SIZE = parseInt(process.env.GROUP_SIZE || '10', 10);
const MIN_AMOUNT = 100;            // GHS 1.00
const MAX_AMOUNT = 100000000;      // GHS 1,000,000.00

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // behind Render's (or any host's) HTTPS proxy
app.use(express.json({ limit: '6mb' }));
// Render's internal database URL needs no SSL; set DATABASE_SSL=true for an external URL.
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined
});

// Basic security headers.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

class UserError extends Error {}
const fail = msg => { throw new UserError(msg); };

// ---------- auth ----------
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Please log in' });
  }
}

async function admin(req, res, next) {
  const r = await db.query('SELECT is_admin FROM users WHERE id = $1', [req.user.id]);
  if (!r.rows[0] || !r.rows[0].is_admin) return res.status(403).json({ error: 'Admins only' });
  next();
}

// Slows down password guessing: 5 wrong tries locks that number for 15 minutes.
const failedLogins = new Map();
function loginLocked(phone) {
  const f = failedLogins.get(phone);
  return f && f.count >= 5 && f.until > Date.now();
}
function loginFailed(phone) {
  const f = failedLogins.get(phone) || { count: 0, until: 0 };
  if (f.until < Date.now()) f.count = 0;
  f.count++;
  f.until = Date.now() + 15 * 60 * 1000;
  failedLogins.set(phone, f);
}

app.post('/signup', async (req, res) => {
  const { fullName, password, acceptTerms } = req.body;
  const phone = normalizePhone(req.body.phone);
  if (!fullName || String(fullName).trim().length < 3) fail('Please enter your full name');
  if (!phone) fail('Enter a valid Ghana phone number, for example 024 123 4567');
  if (!password || String(password).length < 8) fail('Your password must be at least 8 characters');
  if (!acceptTerms) fail('You must read and accept the terms to sign up');
  const hash = await bcrypt.hash(String(password), 10);
  try {
    const r = await db.query(
      'INSERT INTO users (full_name, phone, password_hash, terms_accepted_at) VALUES ($1,$2,$3,NOW()) RETURNING id',
      [String(fullName).trim(), phone, hash]
    );
    res.json({ id: r.rows[0].id });
  } catch {
    fail('That phone number is already registered');
  }
});

app.post('/login', async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) fail('Wrong phone number or password');
  if (loginLocked(phone)) fail('Too many wrong tries. Wait 15 minutes and try again.');
  const r = await db.query('SELECT * FROM users WHERE phone = $1', [phone]);
  const user = r.rows[0];
  if (!user || !(await bcrypt.compare(String(req.body.password || ''), user.password_hash))) {
    loginFailed(phone);
    return res.status(401).json({ error: 'Wrong phone number or password' });
  }
  failedLogins.delete(phone);
  const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
  res.json({ token });
});

app.get('/me', auth, async (req, res) => {
  const r = await db.query(
    `SELECT id, full_name, phone, verified, verification_status, verification_note, is_admin,
       (SELECT COUNT(*)::int FROM notifications n WHERE n.user_id = users.id AND NOT n.read) AS unread
     FROM users WHERE id = $1`, [req.user.id]);
  if (!r.rows[0]) return res.status(401).json({ error: 'Please log in' });
  res.json(r.rows[0]);
});

app.get('/config', (req, res) => {
  res.json({
    groupSize: GROUP_SIZE, mockPayments: momo.isMock, graceDays: parseInt(process.env.GRACE_DAYS || '3', 10),
    supportPhone: process.env.SUPPORT_PHONE || '', supportEmail: process.env.SUPPORT_EMAIL || ''
  });
});

// ---------- identity check ----------
app.post('/identity', auth, async (req, res) => {
  const card = String(req.body.ghanaCard || '').trim().toUpperCase();
  if (!/^GHA-\d{9}-\d$/.test(card)) fail('Enter your Ghana Card number as GHA-123456789-0');
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(req.body.photo || ''));
  if (!m) fail('Please add a clear photo of your Ghana Card (JPG or PNG)');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > 4 * 1024 * 1024) fail('The photo is too large. Please use one under 4 MB.');
  const u = await db.query('SELECT verified FROM users WHERE id=$1', [req.user.id]);
  if (u.rows[0].verified) fail('Your identity is already verified');
  // Stored in the database, because hosts like Render wipe local files on every restart.
  try {
    await db.query(
      `UPDATE users SET ghana_card=$1, id_photo=$2, id_photo_type=$3, verification_status='pending', verification_note=NULL WHERE id=$4`,
      [card, bytes, 'image/' + m[1], req.user.id]
    );
  } catch {
    fail('That Ghana Card number is already registered to another account');
  }
  res.json({ message: 'Thank you. We will check your details and let you know.' });
});

// ---------- groups ----------
function checkAmount(amountPesewas, roundLength) {
  if (!Number.isInteger(amountPesewas) || amountPesewas < MIN_AMOUNT || amountPesewas > MAX_AMOUNT) fail('Enter a contribution between GHS 1 and GHS 1,000,000');
  if (!['week', 'month'].includes(roundLength)) fail('Choose weekly or monthly');
}

// The first open group at this amount with space, that this member is not already in.
const OPEN_GROUP_SQL = `
  SELECT g.* FROM groups g
  WHERE g.status = 'open' AND g.amount_pesewas = $1 AND g.round_length = $2
    AND (SELECT COUNT(*) FROM memberships m WHERE m.group_id = g.id) < g.member_count
    AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.group_id = g.id AND m.user_id = $3)
  ORDER BY g.id LIMIT 1`;

// Open slots and deposits for an amount and round length.
app.get('/preview', auth, async (req, res) => {
  const amount = parseInt(req.query.amountPesewas, 10);
  const roundLength = req.query.roundLength;
  checkAmount(amount, roundLength);
  const g = (await db.query(OPEN_GROUP_SQL, [amount, roundLength, req.user.id])).rows[0];
  const size = g ? g.member_count : GROUP_SIZE;
  let taken = [];
  if (g) taken = (await db.query('SELECT slot FROM memberships WHERE group_id = $1', [g.id])).rows.map(r => r.slot);
  const slots = [];
  for (let s = 1; s <= size; s++) {
    if (!taken.includes(s)) slots.push({ slot: s, depositPesewas: depositFor(amount, size, s) });
  }
  res.json({ groupId: g ? g.id : null, memberCount: size, joined: taken.length, potPesewas: amount * size, slots });
});

// Join a group. slot is optional (next free slot). groupId is the group the preview showed.
app.post('/join', auth, async (req, res) => {
  const { amountPesewas, roundLength, slot, groupId } = req.body;
  checkAmount(amountPesewas, roundLength);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const u = await client.query('SELECT verified FROM users WHERE id = $1', [req.user.id]);
    if (!u.rows[0].verified) fail('Your identity must be verified first');

    let group = null;
    if (groupId) {
      const g = await client.query(OPEN_GROUP_SQL.replace('ORDER BY g.id LIMIT 1', 'AND g.id = $4 FOR UPDATE'), [amountPesewas, roundLength, req.user.id, groupId]);
      group = g.rows[0];
      if (!group && slot) fail('That group has just filled up. Please look at the open slots again.');
    }
    if (!group) {
      const g = await client.query(OPEN_GROUP_SQL + ' FOR UPDATE', [amountPesewas, roundLength, req.user.id]);
      group = g.rows[0];
    }
    if (!group) {
      const g = await client.query(
        'INSERT INTO groups (amount_pesewas, round_length, member_count) VALUES ($1,$2,$3) RETURNING *',
        [amountPesewas, roundLength, GROUP_SIZE]
      );
      group = g.rows[0];
    }

    const takenSlots = (await client.query('SELECT slot FROM memberships WHERE group_id = $1', [group.id])).rows.map(r => r.slot);
    let chosen = slot ? parseInt(slot, 10) : null;
    if (chosen) {
      if (takenSlots.includes(chosen) || chosen < 1 || chosen > group.member_count) fail('That slot has just been taken. Please choose another.');
    } else {
      chosen = 1;
      while (takenSlots.includes(chosen)) chosen++;
    }
    const deposit = depositFor(group.amount_pesewas, group.member_count, chosen);
    const m = await client.query(
      'INSERT INTO memberships (user_id, group_id, slot, deposit_pesewas) VALUES ($1,$2,$3,$4) RETURNING id',
      [req.user.id, group.id, chosen, deposit]
    );
    await client.query('COMMIT');
    res.json({ membershipId: m.rows[0].id, groupId: group.id, slot: chosen, depositPesewas: deposit });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw new UserError('That slot has just been taken. Please choose another.');
    throw e;
  } finally {
    client.release();
  }
});

// Move to another free slot. Allowed while the group is open and the deposit is not yet paid,
// because the deposit depends on the slot.
app.post('/change-slot', auth, async (req, res) => {
  const membershipId = parseInt(req.body.membershipId, 10);
  const slot = parseInt(req.body.slot, 10);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `SELECT m.*, g.status, g.amount_pesewas, g.member_count FROM memberships m JOIN groups g ON g.id = m.group_id
       WHERE m.id = $1 AND m.user_id = $2 FOR UPDATE OF g`, [membershipId, req.user.id]);
    const m = r.rows[0];
    if (!m) fail('Group not found');
    if (m.status !== 'open') fail('The group has started, so slots can no longer change');
    if (m.deposit_status !== 'unpaid') fail('Slots can only be changed before the deposit is paid');
    const pending = await client.query("SELECT 1 FROM transactions WHERE membership_id=$1 AND status='pending'", [membershipId]);
    if (pending.rows[0]) fail('Your deposit payment is being processed. Please wait.');
    if (!(slot >= 1 && slot <= m.member_count)) fail('That slot does not exist');
    const deposit = depositFor(m.amount_pesewas, m.member_count, slot);
    await client.query('UPDATE memberships SET slot=$1, deposit_pesewas=$2 WHERE id=$3', [slot, deposit, membershipId]);
    await client.query('COMMIT');
    res.json({ slot, depositPesewas: deposit });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') throw new UserError('That slot is taken. Please choose another.');
    throw e;
  } finally {
    client.release();
  }
});

// Leave a group before paying the deposit.
app.post('/leave', auth, async (req, res) => {
  const membershipId = parseInt(req.body.membershipId, 10);
  const r = await db.query(
    `SELECT m.id FROM memberships m JOIN groups g ON g.id = m.group_id
     WHERE m.id=$1 AND m.user_id=$2 AND g.status='open' AND m.deposit_status='unpaid'
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.membership_id = m.id AND t.status = 'pending')`,
    [membershipId, req.user.id]);
  if (!r.rows[0]) fail('You can only leave a group before your deposit is paid');
  await db.query("UPDATE transactions SET membership_id=NULL, note='member left' WHERE membership_id=$1", [membershipId]);
  await db.query('DELETE FROM memberships WHERE id=$1', [membershipId]);
  res.json({ message: 'You have left the group' });
});

// ---------- payments ----------
app.post('/pay-deposit', auth, async (req, res) => {
  const membershipId = parseInt(req.body.membershipId, 10);
  const m = await db.query(
    `SELECT m.*, u.phone FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.id = $1 AND m.user_id = $2 AND m.deposit_status = 'unpaid'`,
    [membershipId, req.user.id]
  );
  if (!m.rows[0]) return res.status(404).json({ error: 'No unpaid deposit found' });
  const pending = await db.query("SELECT 1 FROM transactions WHERE membership_id=$1 AND type='deposit' AND status='pending'", [membershipId]);
  if (pending.rows[0]) fail('A deposit request is already waiting. Check your phone to approve it.');
  try {
    const ref = await momo.requestPayment(m.rows[0].phone, m.rows[0].deposit_pesewas, 'Security deposit');
    await db.query(
      `INSERT INTO transactions (user_id, type, amount_pesewas, momo_reference, status, membership_id)
       VALUES ($1,'deposit',$2,$3,'pending',$4)`,
      [req.user.id, m.rows[0].deposit_pesewas, ref, membershipId]
    );
    res.json({ reference: ref, message: 'Approve the payment of ' + cedis(m.rows[0].deposit_pesewas) + ' on your phone' });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.post('/pay-contribution', auth, async (req, res) => {
  const contributionId = parseInt(req.body.contributionId, 10);
  const c = await db.query(
    `SELECT c.*, u.phone FROM contributions c
     JOIN memberships m ON m.id = c.membership_id JOIN users u ON u.id = m.user_id
     WHERE c.id = $1 AND m.user_id = $2 AND c.status IN ('due','late')`,
    [contributionId, req.user.id]
  );
  if (!c.rows[0]) return res.status(404).json({ error: 'No payment due' });
  const pending = await db.query("SELECT 1 FROM transactions WHERE contribution_id=$1 AND status='pending'", [contributionId]);
  if (pending.rows[0]) fail('A payment request is already waiting. Check your phone to approve it.');
  try {
    const ref = await momo.requestPayment(c.rows[0].phone, c.rows[0].amount_pesewas, 'Group contribution');
    await db.query(
      `INSERT INTO transactions (user_id, type, amount_pesewas, momo_reference, status, contribution_id, membership_id)
       VALUES ($1,'contribution',$2,$3,'pending',$4,$5)`,
      [req.user.id, c.rows[0].amount_pesewas, ref, contributionId, c.rows[0].membership_id]
    );
    res.json({ reference: ref, message: 'Approve the payment of ' + cedis(c.rows[0].amount_pesewas) + ' on your phone' });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Lets the screen check a payment straight away instead of waiting for the hourly job.
let lastCheck = 0;
app.post('/check-payments', auth, async (req, res) => {
  if (Date.now() - lastCheck > 10000) {
    lastCheck = Date.now();
    await runAll(db);
  }
  res.json({ ok: true });
});

// ---------- member views ----------
app.get('/my-groups', auth, async (req, res) => {
  const r = await db.query(
    `SELECT m.id AS membership_id, m.slot, m.deposit_pesewas, m.deposit_status, m.deposit_used_pesewas,
       g.id AS group_id, g.amount_pesewas, g.round_length, g.status, g.member_count, g.start_date,
       (SELECT COUNT(*)::int FROM memberships x WHERE x.group_id = g.id) AS joined,
       (SELECT COUNT(*)::int FROM memberships x WHERE x.group_id = g.id AND x.deposit_status <> 'unpaid') AS funded,
       (SELECT r.due_date FROM rounds r WHERE r.group_id = g.id AND r.payout_slot = m.slot) AS payout_date,
       (SELECT r.payout_status FROM rounds r WHERE r.group_id = g.id AND r.payout_slot = m.slot) AS payout_status,
       EXISTS (SELECT 1 FROM transactions t WHERE t.membership_id = m.id AND t.type='deposit' AND t.status='pending') AS deposit_pending
     FROM memberships m JOIN groups g ON g.id = m.group_id
     WHERE m.user_id = $1 ORDER BY (g.status = 'finished'), g.id DESC`,
    [req.user.id]
  );
  res.json(r.rows);
});

app.get('/my-contributions', auth, async (req, res) => {
  const r = await db.query(
    `SELECT c.id, c.amount_pesewas, c.status, r.round_number, r.due_date, m.group_id,
       EXISTS (SELECT 1 FROM transactions t WHERE t.contribution_id = c.id AND t.status='pending') AS pending
     FROM contributions c JOIN memberships m ON m.id = c.membership_id JOIN rounds r ON r.id = c.round_id
     WHERE m.user_id = $1 AND c.status IN ('due','late') AND r.due_date <= CURRENT_DATE + 14
     ORDER BY r.due_date`,
    [req.user.id]
  );
  res.json(r.rows);
});

// Group dashboard: members by slot, the current round, and who has paid.
app.get('/groups/:id', auth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const mine = await db.query('SELECT slot FROM memberships WHERE group_id=$1 AND user_id=$2', [id, req.user.id]);
  if (!mine.rows[0]) return res.status(404).json({ error: 'Group not found' });
  const g = (await db.query('SELECT * FROM groups WHERE id=$1', [id])).rows[0];
  const members = (await db.query(
    `SELECT m.slot, split_part(u.full_name, ' ', 1) AS first_name, m.deposit_status, m.user_id = $2 AS me
     FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 ORDER BY m.slot`, [id, req.user.id])).rows;
  const rounds = (await db.query(
    `SELECT r.id, r.round_number, r.due_date, r.payout_slot, r.payout_status, r.paid_at,
       (SELECT COUNT(*)::int FROM contributions c WHERE c.round_id = r.id AND c.status = 'paid') AS paid_count,
       (SELECT COUNT(*)::int FROM contributions c WHERE c.round_id = r.id AND c.status = 'missed') AS covered_count
     FROM rounds r WHERE r.group_id = $1 ORDER BY r.round_number`, [id])).rows;
  const current = rounds.find(r => r.payout_status !== 'paid') || null;
  let currentPayments = [];
  if (current) {
    currentPayments = (await db.query(
      `SELECT m.slot, c.status FROM contributions c JOIN memberships m ON m.id = c.membership_id
       WHERE c.round_id = $1 ORDER BY m.slot`, [current.id])).rows;
  }
  res.json({
    group: g, mySlot: mine.rows[0].slot, potPesewas: Number(g.amount_pesewas) * g.member_count,
    members: members.map(m => ({ ...m, paidThisRound: (currentPayments.find(p => p.slot === m.slot) || {}).status || null })),
    rounds, currentRound: current
  });
});

app.get('/my-transactions', auth, async (req, res) => {
  const r = await db.query(
    `SELECT t.id, t.type, t.amount_pesewas, t.momo_reference, t.status, t.note, t.created_at, m.group_id
     FROM transactions t LEFT JOIN memberships m ON m.id = t.membership_id
     WHERE t.user_id = $1 ORDER BY t.id DESC LIMIT 200`, [req.user.id]);
  res.json(r.rows);
});

app.get('/notifications', auth, async (req, res) => {
  const r = await db.query('SELECT id, message, read, created_at FROM notifications WHERE user_id=$1 ORDER BY id DESC LIMIT 100', [req.user.id]);
  res.json(r.rows);
});

app.post('/notifications/read', auth, async (req, res) => {
  await db.query('UPDATE notifications SET read = TRUE WHERE user_id = $1 AND NOT read', [req.user.id]);
  res.json({ ok: true });
});

// ---------- admin ----------
app.get('/admin/overview', auth, admin, async (req, res) => {
  const q = sql => db.query(sql).then(r => r.rows);
  res.json({
    verifications: await q(`SELECT id, full_name, phone, ghana_card, created_at FROM users WHERE verification_status='pending' ORDER BY id`),
    groups: await q(`SELECT g.id, g.amount_pesewas, g.round_length, g.status, g.member_count, g.start_date,
                       (SELECT COUNT(*)::int FROM memberships m WHERE m.group_id=g.id) AS joined,
                       (SELECT COUNT(*)::int FROM memberships m WHERE m.group_id=g.id AND m.deposit_status<>'unpaid') AS funded
                     FROM groups g ORDER BY g.id DESC LIMIT 200`),
    failedPayouts: await q(`SELECT r.id AS round_id, r.group_id, r.round_number, r.payout_slot, r.due_date
                            FROM rounds r WHERE r.payout_status='failed' ORDER BY r.id`),
    shortfalls: await q(`SELECT m.id AS membership_id, m.group_id, m.slot, u.full_name, u.phone,
                           m.deposit_used_pesewas - m.deposit_pesewas AS short_pesewas, m.shortfall_recovered_pesewas
                         FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.deposit_used_pesewas > m.deposit_pesewas`),
    failedRefunds: await q(`SELECT m.id AS membership_id, m.group_id, u.full_name, u.phone, m.deposit_pesewas - m.deposit_used_pesewas AS refund_pesewas
                            FROM memberships m JOIN users u ON u.id=m.user_id JOIN groups g ON g.id=m.group_id
                            WHERE g.status='finished' AND m.deposit_status='held'
                              AND (SELECT COUNT(*) FROM transactions t WHERE t.membership_id=m.id AND t.type='refund' AND t.status='failed') >= 3`),
    pendingTransactions: await q(`SELECT id, type, amount_pesewas, momo_reference, created_at FROM transactions WHERE status='pending' ORDER BY id`)
  });
});

app.get('/admin/photo/:userId', auth, admin, async (req, res) => {
  const r = await db.query('SELECT id_photo, id_photo_type FROM users WHERE id=$1', [parseInt(req.params.userId, 10)]);
  const u = r.rows[0];
  if (!u || !u.id_photo) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  res.type(u.id_photo_type || 'image/jpeg').send(u.id_photo);
});

app.post('/admin/verify', auth, admin, async (req, res) => {
  const userId = parseInt(req.body.userId, 10);
  const approve = !!req.body.approve;
  const note = req.body.note ? String(req.body.note).slice(0, 300) : null;
  const r = await db.query(
    `UPDATE users SET verified=$1, verification_status=$2, verification_note=$3 WHERE id=$4 AND verification_status='pending' RETURNING id`,
    [approve, approve ? 'approved' : 'rejected', note, userId]);
  if (!r.rows[0]) fail('No pending check for that member');
  await notify(db, userId, approve
    ? 'Your identity has been verified. You can now join a group.'
    : 'We could not verify your identity' + (note ? ': ' + note : '') + '. Please send your Ghana Card details again.');
  res.json({ ok: true });
});

// After checking a failed payout with MTN, put it back in the queue.
app.post('/admin/retry-payout', auth, admin, async (req, res) => {
  const r = await db.query("UPDATE rounds SET payout_status='pending' WHERE id=$1 AND payout_status='failed' RETURNING id", [parseInt(req.body.roundId, 10)]);
  if (!r.rows[0]) fail('No failed payout for that round');
  await runAll(db);
  res.json({ ok: true });
});

app.post('/admin/run-jobs', auth, admin, async (req, res) => {
  res.json(await runAll(db));
});

// Lets a scheduler (for example a Render Cron Job or cron-job.org) run the jobs when the
// server sleeps between visits. Call with header  X-Jobs-Secret: <JOBS_SECRET>.
app.post('/jobs/run', async (req, res) => {
  const secret = process.env.JOBS_SECRET;
  const given = String(req.get('x-jobs-secret') || '');
  if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  res.json(await runAll(db));
});

// ---------- screens and errors ----------
app.use(express.static(path.join(__dirname, 'public')));

app.use((err, req, res, next) => {
  if (err instanceof UserError) return res.status(400).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That upload is too large' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

async function start() {
  // Creates any missing tables and columns. Safe to run on every start.
  await db.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  if (process.env.RUN_JOBS !== '0') startJobs(db);
  app.listen(process.env.PORT || 3000, () => {
    console.log('Savings Circle running on port ' + (process.env.PORT || 3000));
    if (momo.isMock) console.log('MoMo is in MOCK mode: no real money moves. Set MOMO_ENV to use MTN.');
  });
}

if (require.main === module) {
  start().catch(e => { console.error('Could not start:', e.message); process.exit(1); });
}

module.exports = { app, db };
