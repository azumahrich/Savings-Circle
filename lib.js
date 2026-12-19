// Shared helpers.

// Deposit rate by slot: 50%, 40%, 30%, then 20% for everyone else (spec section 3).
function depositRate(slot) {
  if (slot === 1) return 0.5;
  if (slot === 2) return 0.4;
  if (slot === 3) return 0.3;
  return 0.2;
}

function depositFor(amountPesewas, memberCount, slot) {
  return Math.round(Number(amountPesewas) * memberCount * depositRate(slot));
}

// Turn 024 123 4567, +233 24 123 4567 or 233241234567 into 233241234567.
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^0\d{9}$/.test(digits)) return '233' + digits.slice(1);
  if (/^233\d{9}$/.test(digits)) return digits;
  if (/^\d{9}$/.test(digits)) return '233' + digits;
  return null;
}

const cedis = p => 'GHS ' + (Number(p) / 100).toFixed(2);

// Records an in-app notification. Hook an SMS provider in here when you have one.
async function notify(db, userId, message) {
  await db.query('INSERT INTO notifications (user_id, message) VALUES ($1,$2)', [userId, message]);
  if (process.env.SMS_LOG === '1') console.log('[SMS to user ' + userId + '] ' + message);
}

module.exports = { depositRate, depositFor, normalizePhone, cedis, notify };
