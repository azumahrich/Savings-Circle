// End-to-end test of a whole savings cycle, using mock MoMo and a throwaway database.
// It WIPES the database it points at, so it only runs with MOMO_ENV=mock and TEST_RESET=1.
// Usage: start the server (npm start), then: TEST_RESET=1 npm test
require('dotenv').config();
const assert = require('assert');
const { Client, types } = require('pg');
types.setTypeParser(20, v => parseInt(v, 10));

if (process.env.MOMO_ENV !== 'mock' || process.env.TEST_RESET !== '1') {
  console.error('Refusing to run: this test wipes the database. Use MOMO_ENV=mock and TEST_RESET=1 on a test database.');
  process.exit(1);
}
const BASE = 'http://localhost:' + (process.env.PORT || 3000);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function call(token, method, path, body) {
  const r = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
async function ok(token, method, path, body) {
  const r = await call(token, method, path, body);
  if (r.status >= 300) throw new Error(method + ' ' + path + ' -> ' + r.status + ' ' + JSON.stringify(r.data));
  return r.data;
}

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query('TRUNCATE notifications, transactions, contributions, rounds, memberships, groups, users RESTART IDENTITY CASCADE');
  const q = (s, p) => db.query(s, p).then(r => r.rows);
  const passTime = async days => {
    await q('UPDATE rounds SET due_date = due_date - $1::int', [days]);
    await q("UPDATE groups SET start_date = start_date - $1::int WHERE start_date IS NOT NULL", [days]);
  };

  // Admin
  await ok(null, 'POST', '/signup', { fullName: 'Admin Person', phone: '0200000000', password: 'adminpass1', acceptTerms: true });
  await q("UPDATE users SET is_admin=TRUE, verified=TRUE, verification_status='approved' WHERE phone='233200000000'");
  const admin = (await ok(null, 'POST', '/login', { phone: '020 000 0000', password: 'adminpass1' })).token;

  // Validation
  assert.equal((await call(null, 'POST', '/signup', { fullName: 'No Terms', phone: '0241111111', password: 'password1' })).status, 400);
  assert.equal((await call(null, 'POST', '/signup', { fullName: 'Bad Phone', phone: '12', password: 'password1', acceptTerms: true })).status, 400);

  // Ten members sign up and send their Ghana Card
  const tokens = [];
  for (let i = 1; i <= 10; i++) {
    const phone = '024' + String(1000000 + i);
    await ok(null, 'POST', '/signup', { fullName: 'Member ' + i + ' Test', phone, password: 'password' + i, acceptTerms: true });
    tokens[i] = (await ok(null, 'POST', '/login', { phone, password: 'password' + i })).token;
  }
  // Not verified yet: cannot join
  assert.match((await call(tokens[1], 'POST', '/join', { amountPesewas: 10000, roundLength: 'week' })).data.error, /verified/);
  for (let i = 1; i <= 10; i++) {
    await ok(tokens[i], 'POST', '/identity', { ghanaCard: 'GHA-' + String(700000000 + i) + '-' + (i % 10), photo: PNG });
  }
  const pending = (await ok(admin, 'GET', '/admin/overview')).verifications;
  assert.equal(pending.length, 10);
  assert.equal((await call(tokens[1], 'GET', '/admin/overview')).status, 403, 'members cannot open admin');
  for (const u of pending) await ok(admin, 'POST', '/admin/verify', { userId: u.id, approve: true });

  // Preview: GHS 100 weekly, 10 members -> pot GHS 1,000
  let p = await ok(tokens[1], 'GET', '/preview?amountPesewas=10000&roundLength=week');
  assert.equal(p.potPesewas, 100000);
  assert.deepEqual(p.slots.slice(0, 5).map(s => s.depositPesewas), [50000, 40000, 30000, 20000, 20000]);

  // Member 1 picks slot 3, then changes to slot 1 before paying
  const j1 = await ok(tokens[1], 'POST', '/join', { amountPesewas: 10000, roundLength: 'week', slot: 3, groupId: p.groupId });
  assert.equal(j1.depositPesewas, 30000);
  const ch = await ok(tokens[1], 'POST', '/change-slot', { membershipId: j1.membershipId, slot: 1 });
  assert.equal(ch.depositPesewas, 50000);
  // Member 2 cannot take slot 1
  p = await ok(tokens[2], 'GET', '/preview?amountPesewas=10000&roundLength=week');
  assert.ok(!p.slots.find(s => s.slot === 1));
  assert.equal((await call(tokens[2], 'POST', '/join', { amountPesewas: 10000, roundLength: 'week', slot: 1, groupId: p.groupId })).status, 400);
  // Members 2..10 take the next free slot
  const memberships = { 1: j1.membershipId };
  for (let i = 2; i <= 10; i++) {
    const j = await ok(tokens[i], 'POST', '/join', { amountPesewas: 10000, roundLength: 'week' });
    assert.equal(j.groupId, j1.groupId);
    assert.equal(j.slot, i);
    memberships[i] = j.membershipId;
  }
  // Member 1 cannot join the same group twice: a second join opens a new group
  const extra = await ok(tokens[1], 'POST', '/join', { amountPesewas: 10000, roundLength: 'week' });
  assert.notEqual(extra.groupId, j1.groupId);
  await ok(tokens[1], 'POST', '/leave', { membershipId: extra.membershipId });

  // Deposits. Group should not start until all ten are paid.
  for (let i = 1; i <= 9; i++) await ok(tokens[i], 'POST', '/pay-deposit', { membershipId: memberships[i] });
  assert.match((await call(tokens[1], 'POST', '/pay-deposit', { membershipId: memberships[1] })).data.error, /already waiting/, 'no double deposit');
  await ok(admin, 'POST', '/admin/run-jobs');
  assert.equal((await q('SELECT status FROM groups WHERE id=$1', [j1.groupId]))[0].status, 'open');
  await ok(tokens[10], 'POST', '/pay-deposit', { membershipId: memberships[10] });
  await ok(admin, 'POST', '/admin/run-jobs');
  assert.equal((await q('SELECT status FROM groups WHERE id=$1', [j1.groupId]))[0].status, 'running');
  assert.equal((await q('SELECT COUNT(*)::int n FROM rounds WHERE group_id=$1', [j1.groupId]))[0].n, 10);
  assert.equal((await q('SELECT COUNT(*)::int n FROM contributions'))[0].n, 100);
  assert.equal((await call(tokens[3], 'POST', '/change-slot', { membershipId: memberships[3], slot: 4 })).status, 400, 'no slot change after start');

  // Ten rounds. Member 5 misses round 2.
  for (let round = 1; round <= 10; round++) {
    await passTime(7); // a week passes: this round is due today
    for (let i = 1; i <= 10; i++) {
      if (i === 5 && round === 2) continue;
      const due = await ok(tokens[i], 'GET', '/my-contributions');
      const c = due.find(x => x.round_number === round);
      assert.ok(c, 'member ' + i + ' should owe round ' + round);
      await ok(tokens[i], 'POST', '/pay-contribution', { contributionId: c.id });
    }
    await ok(admin, 'POST', '/admin/run-jobs');
    if (round === 2) {
      // Payout waits for member 5 during the grace period
      let r2 = (await q('SELECT payout_status FROM rounds WHERE group_id=$1 AND round_number=2', [j1.groupId]))[0];
      assert.equal(r2.payout_status, 'pending');
      await passTime(1); // a day after the due date
      await ok(admin, 'POST', '/admin/run-jobs');
      const dash = await ok(tokens[1], 'GET', '/groups/' + j1.groupId);
      assert.equal(dash.currentRound.round_number, 2);
      assert.equal(dash.members.find(m => m.slot === 5).paidThisRound, 'late');
      await passTime(3); // grace period of 3 days is over
      await ok(admin, 'POST', '/admin/run-jobs');
      r2 = (await q('SELECT payout_status FROM rounds WHERE group_id=$1 AND round_number=2', [j1.groupId]))[0];
      assert.equal(r2.payout_status, 'paid', 'deposit covered the missed payment');
      const m5 = (await q('SELECT deposit_used_pesewas, deposit_status FROM memberships WHERE id=$1', [memberships[5]]))[0];
      assert.equal(m5.deposit_used_pesewas, 10000);
      assert.equal(m5.deposit_status, 'held');
      await passTime(-4);
    }
    const r = (await q('SELECT payout_status FROM rounds WHERE group_id=$1 AND round_number=$2', [j1.groupId, round]))[0];
    assert.equal(r.payout_status, 'paid', 'round ' + round + ' paid');
  }
  await ok(admin, 'POST', '/admin/run-jobs');

  // Finished, payouts and refunds correct
  assert.equal((await q('SELECT status FROM groups WHERE id=$1', [j1.groupId]))[0].status, 'finished');
  const payouts = await q("SELECT amount_pesewas FROM transactions WHERE type='payout' AND status='successful'");
  assert.equal(payouts.length, 10);
  assert.ok(payouts.every(x => x.amount_pesewas === 100000), 'every pot is GHS 1,000');
  const refunds = await q(`SELECT m.slot, t.amount_pesewas FROM transactions t JOIN memberships m ON m.id=t.membership_id
                           WHERE t.type='refund' AND t.status='successful' ORDER BY m.slot`);
  assert.deepEqual(refunds.map(x => x.amount_pesewas), [50000, 40000, 30000, 20000, 10000, 20000, 20000, 20000, 20000, 20000]);
  assert.equal((await q("SELECT COUNT(*)::int n FROM memberships WHERE deposit_status='refunded'"))[0].n, 10);

  // Money balances: everything collected was paid back out
  const sum = async t => (await q("SELECT COALESCE(SUM(amount_pesewas),0)::bigint s FROM transactions WHERE status='successful' AND type=$1", [t]))[0].s;
  const inflow = (await sum('deposit')) + (await sum('contribution'));
  const outflow = (await sum('payout')) + (await sum('refund'));
  assert.equal(inflow, outflow, 'money in equals money out');

  const notes = await ok(tokens[5], 'GET', '/notifications');
  assert.ok(notes.some(n => /missed round 2/.test(n.message)));
  assert.ok(notes.some(n => /Reminder/.test(n.message)));
  const hist = await ok(tokens[5], 'GET', '/my-transactions');
  assert.equal(hist.filter(t => t.type === 'contribution').length, 9);

  console.log('All checks passed: sign-up, ID check, slots, deposits, 10 rounds, missed payment, payouts, refunds.');
  console.log('Money in: GHS ' + (inflow / 100).toFixed(2) + ', money out: GHS ' + (outflow / 100).toFixed(2));
  await db.end();
})().catch(e => { console.error('TEST FAILED:', e.message); process.exit(1); });
