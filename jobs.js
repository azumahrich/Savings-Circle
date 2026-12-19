// jobs.js — the engine that runs the groups (part 4 of the spec).
// Every hour (JOB_INTERVAL_MINUTES) it:
//   1. releases slots whose deposit was never paid
//   2. confirms pending MoMo payments, payouts and refunds
//   3. starts groups that are full and fully funded
//   4. sends reminders two days before a contribution is due
//   5. marks late, then missed, contributions (the deposit covers missed ones)
//   6. sends each round's pot
//   7. finishes groups and refunds what is left of each deposit
const momo = require('./momo');
const { cedis, notify } = require('./lib');

const GRACE_DAYS = parseInt(process.env.GRACE_DAYS || '3', 10);
const DEPOSIT_WINDOW_HOURS = parseInt(process.env.DEPOSIT_WINDOW_HOURS || '48', 10);
const PENDING_EXPIRY_HOURS = 24;
const MAX_REFUND_ATTEMPTS = 3;
const LOCK_ID = 727001; // stops two copies of the jobs running at once, even on two servers

function daysFor(roundLength) {
  // Months are treated as 30 days (see "Open decisions" in the spec).
  return roundLength === 'week' ? 7 : 30;
}

async function notifyAdmins(db, message) {
  const a = await db.query('SELECT id FROM users WHERE is_admin');
  for (const row of a.rows) await notify(db, row.id, message);
}

async function inTransaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

// 1. A member who takes a slot has DEPOSIT_WINDOW_HOURS to pay the deposit, or the slot is freed.
async function releaseUnpaidSlots(db) {
  const stale = await db.query(
    `SELECT m.id, m.user_id, m.slot, m.group_id FROM memberships m JOIN groups g ON g.id = m.group_id
     WHERE g.status = 'open' AND m.deposit_status = 'unpaid'
       AND m.joined_at < NOW() - ($1::int * INTERVAL '1 hour')
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.membership_id = m.id AND t.status = 'pending')`,
    [DEPOSIT_WINDOW_HOURS]
  );
  for (const m of stale.rows) {
    await inTransaction(db, async c => {
      await c.query("UPDATE transactions SET membership_id = NULL, note = 'slot released' WHERE membership_id = $1", [m.id]);
      await c.query('DELETE FROM memberships WHERE id = $1', [m.id]);
    });
    await notify(db, m.user_id, `Your slot ${m.slot} in group ${m.group_id} was released because the deposit was not paid within ${DEPOSIT_WINDOW_HOURS} hours. You can join again at any time.`);
  }
}

// 2. Check pending MoMo movements and update the records.
async function confirmPending(db) {
  const p = await db.query("SELECT * FROM transactions WHERE status = 'pending' ORDER BY id");
  for (const t of p.rows) {
    const incoming = t.type === 'deposit' || t.type === 'contribution';
    let status;
    try {
      status = incoming ? await momo.paymentStatus(t.momo_reference) : await momo.payoutStatus(t.momo_reference);
    } catch (e) {
      console.error('Status check failed for transaction', t.id, e.message);
      continue;
    }
    const expired = status === 'PENDING' && incoming &&
      Date.now() - new Date(t.created_at).getTime() > PENDING_EXPIRY_HOURS * 3600 * 1000;

    if (status === 'SUCCESSFUL') {
      await inTransaction(db, async c => {
        await c.query("UPDATE transactions SET status='successful', updated_at=NOW() WHERE id=$1", [t.id]);
        if (t.type === 'deposit') {
          await c.query("UPDATE memberships SET deposit_status='held' WHERE id=$1 AND deposit_status='unpaid'", [t.membership_id]);
        } else if (t.type === 'contribution') {
          // If the grace period ran out while the payment was pending, give the deposit back.
          const prev = await c.query('SELECT status, membership_id, amount_pesewas FROM contributions WHERE id=$1', [t.contribution_id]);
          if (prev.rows[0] && prev.rows[0].status === 'missed') {
            await c.query(
              `UPDATE memberships SET deposit_used_pesewas = GREATEST(0, deposit_used_pesewas - $1),
                 deposit_status = CASE WHEN deposit_status = 'used' AND deposit_used_pesewas - $1 < deposit_pesewas THEN 'held' ELSE deposit_status END
               WHERE id=$2`,
              [prev.rows[0].amount_pesewas, prev.rows[0].membership_id]
            );
          }
          await c.query("UPDATE contributions SET status='paid', paid_at=NOW() WHERE id=$1", [t.contribution_id]);
        } else if (t.type === 'payout') {
          await c.query("UPDATE rounds SET payout_status='paid', paid_at=NOW() WHERE id=$1", [t.round_id]);
        } else if (t.type === 'refund') {
          await c.query("UPDATE memberships SET deposit_status='refunded' WHERE id=$1", [t.membership_id]);
        }
      });
      const msg = {
        deposit: `Your security deposit of ${cedis(t.amount_pesewas)} was received. Your slot is confirmed.`,
        contribution: `Your contribution of ${cedis(t.amount_pesewas)} was received. Thank you.`,
        payout: `You have been paid ${cedis(t.amount_pesewas)} to your MoMo wallet.`,
        refund: `Your deposit refund of ${cedis(t.amount_pesewas)} has been sent to your MoMo wallet.`
      }[t.type];
      await notify(db, t.user_id, msg);
      if (t.type === 'payout') {
        const r = await db.query(
          `SELECT m.user_id, r.round_number FROM rounds r JOIN memberships m ON m.group_id = r.group_id
           WHERE r.id = $1 AND m.user_id <> $2`, [t.round_id, t.user_id]);
        for (const row of r.rows) await notify(db, row.user_id, `Round ${row.round_number} has been paid out.`);
      }
    } else if (status === 'FAILED' || expired) {
      await db.query("UPDATE transactions SET status='failed', updated_at=NOW(), note=$2 WHERE id=$1",
        [t.id, expired ? 'not approved in time' : 'failed at MoMo']);
      if (incoming) {
        await notify(db, t.user_id, `Your ${t.type} payment of ${cedis(t.amount_pesewas)} did not go through. Please try again from the app.`);
      } else if (t.type === 'payout') {
        await db.query("UPDATE rounds SET payout_status='failed' WHERE id=$1", [t.round_id]);
        await notifyAdmins(db, `Payout of ${cedis(t.amount_pesewas)} (transaction ${t.id}) failed. Review it in the admin page.`);
      } else {
        await notifyAdmins(db, `Deposit refund of ${cedis(t.amount_pesewas)} (transaction ${t.id}) failed. It will be retried.`);
      }
    }
  }
}

// 3. Start groups that are full and where every deposit is held.
async function startFullGroups(db) {
  const full = await db.query(
    `SELECT g.* FROM groups g
     WHERE g.status = 'open'
       AND (SELECT COUNT(*) FROM memberships m WHERE m.group_id = g.id AND m.deposit_status = 'held') = g.member_count`
  );
  for (const g of full.rows) {
    const days = daysFor(g.round_length);
    await inTransaction(db, async c => {
      const upd = await c.query("UPDATE groups SET status='running', start_date=CURRENT_DATE WHERE id=$1 AND status='open'", [g.id]);
      if (!upd.rowCount) return;
      await c.query(
        `INSERT INTO rounds (group_id, round_number, due_date, payout_slot)
         SELECT $1::int, n, CURRENT_DATE + (n * $2::int), n FROM generate_series(1, $3::int) AS n`,
        [g.id, days, g.member_count]
      );
      await c.query(
        `INSERT INTO contributions (membership_id, round_id, amount_pesewas)
         SELECT m.id, r.id, $2 FROM memberships m JOIN rounds r ON r.group_id = m.group_id WHERE m.group_id = $1`,
        [g.id, g.amount_pesewas]
      );
    });
    const members = await db.query(
      `SELECT m.user_id, m.slot, r.due_date FROM memberships m
       JOIN rounds r ON r.group_id = m.group_id AND r.payout_slot = m.slot WHERE m.group_id = $1`, [g.id]);
    for (const m of members.rows) {
      await notify(db, m.user_id, `Group ${g.id} is full and has started. Your payout (slot ${m.slot}) is due on ${m.due_date.toISOString().slice(0, 10)}.`);
    }
  }
}

// 4. Reminder two days before the due date.
async function sendReminders(db) {
  const r = await db.query(
    `UPDATE contributions c SET reminded_at = NOW()
     FROM rounds r, memberships m
     WHERE r.id = c.round_id AND m.id = c.membership_id
       AND c.status = 'due' AND c.reminded_at IS NULL AND r.due_date <= CURRENT_DATE + 2
     RETURNING m.user_id, c.amount_pesewas, r.due_date, r.round_number, m.group_id`
  );
  for (const row of r.rows) {
    await notify(db, row.user_id, `Reminder: your contribution of ${cedis(row.amount_pesewas)} for group ${row.group_id}, round ${row.round_number}, is due on ${row.due_date.toISOString().slice(0, 10)}.`);
  }
}

// 5. Mark late, then missed. A missed amount is taken from the deposit.
async function handleLateAndMissed(db) {
  const late = await db.query(
    `UPDATE contributions c SET status = 'late'
     FROM rounds r, memberships m
     WHERE r.id = c.round_id AND m.id = c.membership_id AND c.status = 'due' AND r.due_date < CURRENT_DATE
     RETURNING m.user_id, c.amount_pesewas, r.round_number, m.group_id`
  );
  for (const row of late.rows) {
    await notify(db, row.user_id, `Your contribution of ${cedis(row.amount_pesewas)} for group ${row.group_id}, round ${row.round_number}, is late. Please pay within ${GRACE_DAYS} days or it will be taken from your deposit.`);
  }

  const missed = await db.query(
    `SELECT c.id, c.membership_id, c.amount_pesewas, m.user_id, r.round_number
     FROM contributions c JOIN rounds r ON r.id = c.round_id JOIN memberships m ON m.id = c.membership_id
     WHERE c.status = 'late' AND r.due_date + $1::int < CURRENT_DATE
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.contribution_id = c.id AND t.status = 'pending')`,
    [GRACE_DAYS]
  );
  for (const c of missed.rows) {
    const m = await inTransaction(db, async cl => {
      await cl.query("UPDATE contributions SET status='missed' WHERE id=$1", [c.id]);
      const u = await cl.query(
        `UPDATE memberships SET deposit_used_pesewas = deposit_used_pesewas + $1,
           deposit_status = CASE WHEN deposit_used_pesewas + $1 >= deposit_pesewas THEN 'used' ELSE deposit_status END
         WHERE id=$2 RETURNING deposit_pesewas, deposit_used_pesewas`,
        [c.amount_pesewas, c.membership_id]
      );
      return u.rows[0];
    });
    const left = Math.max(0, m.deposit_pesewas - m.deposit_used_pesewas);
    const short = Math.max(0, m.deposit_used_pesewas - m.deposit_pesewas);
    let msg = `You missed round ${c.round_number}. ${cedis(c.amount_pesewas)} was taken from your deposit to keep the group paid. Deposit left to refund: ${cedis(left)}.`;
    if (short > 0) msg += ` You now owe ${cedis(short)} beyond your deposit; it will be taken from your payout.`;
    await notify(db, c.user_id, msg);
    if (short > 0) await notifyAdmins(db, `Membership ${c.membership_id} has missed more than its deposit covers (short by ${cedis(short)}).`);
  }
}

// 6. Pay out each round once every contribution is paid or covered.
async function sendPayouts(db) {
  const rounds = await db.query(
    `SELECT r.*, g.amount_pesewas, g.member_count FROM rounds r JOIN groups g ON g.id = r.group_id
     WHERE g.status = 'running' AND r.payout_status = 'pending' AND r.due_date <= CURRENT_DATE
       AND NOT EXISTS (SELECT 1 FROM contributions c WHERE c.round_id = r.id AND c.status IN ('due','late'))
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.round_id = r.id AND t.type = 'payout' AND t.status IN ('pending','successful'))
     ORDER BY r.due_date, r.id`
  );
  for (const r of rounds.rows) {
    const who = await db.query(
      `SELECT u.id, u.phone, m.id AS membership_id, m.deposit_pesewas, m.deposit_used_pesewas, m.shortfall_recovered_pesewas
       FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 AND m.slot = $2`,
      [r.group_id, r.payout_slot]
    );
    const w = who.rows[0];
    const pot = Number(r.amount_pesewas) * r.member_count;
    // If this member missed more than their deposit covers, take the difference from their pot.
    const owed = Math.max(0, w.deposit_used_pesewas - w.deposit_pesewas - w.shortfall_recovered_pesewas);
    const amount = Math.max(0, pot - owed);
    try {
      const ref = await momo.sendPayout(w.phone, amount, 'Savings group payout');
      await inTransaction(db, async c => {
        await c.query(
          `INSERT INTO transactions (user_id, type, amount_pesewas, momo_reference, status, membership_id, round_id, note)
           VALUES ($1,'payout',$2,$3,'pending',$4,$5,$6)`,
          [w.id, amount, ref, w.membership_id, r.id, owed ? 'less ' + cedis(owed) + ' owed for missed rounds' : null]
        );
        if (owed) await c.query('UPDATE memberships SET shortfall_recovered_pesewas = shortfall_recovered_pesewas + $1 WHERE id=$2', [owed, w.membership_id]);
      });
      if (owed) await notify(db, w.id, `${cedis(owed)} owed for missed rounds was taken from your payout of ${cedis(pot)}.`);
    } catch (e) {
      await db.query("UPDATE rounds SET payout_status='failed' WHERE id=$1", [r.id]);
      await notifyAdmins(db, `Could not send the payout for group ${r.group_id}, round ${r.round_number}: ${e.message}`);
    }
  }
}

// 7. Finish groups whose rounds are all paid, then refund what is left of each deposit.
async function finishGroups(db) {
  const done = await db.query(
    `UPDATE groups g SET status = 'finished'
     WHERE g.status = 'running'
       AND NOT EXISTS (SELECT 1 FROM rounds r WHERE r.group_id = g.id AND r.payout_status <> 'paid')
     RETURNING g.id`
  );
  for (const g of done.rows) {
    const m = await db.query('SELECT user_id FROM memberships WHERE group_id = $1', [g.id]);
    for (const row of m.rows) await notify(db, row.user_id, `Group ${g.id} has finished. Your deposit refund is on its way. You can join a new group at any time.`);
  }
}

async function refundDeposits(db) {
  const members = await db.query(
    `SELECT m.id, m.user_id, u.phone, m.deposit_pesewas - m.deposit_used_pesewas AS refund
     FROM memberships m JOIN users u ON u.id = m.user_id JOIN groups g ON g.id = m.group_id
     WHERE g.status = 'finished' AND m.deposit_status = 'held'
       AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.membership_id = m.id AND t.type = 'refund' AND t.status IN ('pending','successful'))
       AND (SELECT COUNT(*) FROM transactions t WHERE t.membership_id = m.id AND t.type = 'refund' AND t.status = 'failed') < $1`,
    [MAX_REFUND_ATTEMPTS]
  );
  for (const m of members.rows) {
    if (m.refund <= 0) {
      await db.query("UPDATE memberships SET deposit_status='used' WHERE id=$1", [m.id]);
      continue;
    }
    try {
      const ref = await momo.sendPayout(m.phone, m.refund, 'Deposit refund');
      await db.query(
        `INSERT INTO transactions (user_id, type, amount_pesewas, momo_reference, status, membership_id)
         VALUES ($1,'refund',$2,$3,'pending',$4)`,
        [m.user_id, m.refund, ref, m.id]
      );
    } catch (e) {
      await db.query(
        `INSERT INTO transactions (user_id, type, amount_pesewas, status, membership_id, note)
         VALUES ($1,'refund',$2,'failed',$3,$4)`,
        [m.user_id, m.refund, m.id, e.message]
      );
    }
  }
}

async function runAll(db) {
  const lock = await db.connect();
  try {
    const got = await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!got.rows[0].ok) return { skipped: true };
    const steps = { releaseUnpaidSlots, confirmPending, startFullGroups, sendReminders, handleLateAndMissed, sendPayouts, finishGroups, refundDeposits };
    for (const [name, fn] of Object.entries(steps)) {
      try { await fn(db); } catch (e) { console.error('Job error in ' + name + ':', e.message); }
    }
    // Payouts and refunds just sent can often be confirmed straight away.
    try { await confirmPending(db); } catch (e) { console.error('Job error in confirmPending:', e.message); }
    return { skipped: false };
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    lock.release();
  }
}

function startJobs(db) {
  const minutes = parseInt(process.env.JOB_INTERVAL_MINUTES || '60', 10);
  runAll(db).catch(e => console.error('Job error:', e.message));
  setInterval(() => runAll(db).catch(e => console.error('Job error:', e.message)), minutes * 60 * 1000);
}

module.exports = { startJobs, runAll };
