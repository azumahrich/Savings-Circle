// momo.js — MTN Mobile Money Collection and Disbursement (part 3 of the spec).
//
// MOMO_ENV=mock     no money moves; every request succeeds. For local testing only.
// MOMO_ENV=sandbox  MTN's sandbox (currency EUR, test numbers).
// MOMO_ENV=mtnghana (or the value MTN gives you) live, currency GHS.
//
// Check every endpoint and field against MTN's current developer documentation
// before going live: https://momodeveloper.mtn.com
const crypto = require('crypto');

const env = process.env.MOMO_ENV || 'mock';
const base = process.env.MOMO_BASE_URL || 'https://sandbox.momodeveloper.mtn.com';
const currency = process.env.MOMO_CURRENCY || (env === 'sandbox' ? 'EUR' : 'GHS');
const isMock = env === 'mock';

// Access tokens last about an hour; keep each one until shortly before it expires.
const tokenCache = {};
async function getToken(product, key, user, secret) {
  const cached = tokenCache[product];
  if (cached && cached.expires > Date.now()) return cached.token;
  const basic = Buffer.from(user + ':' + secret).toString('base64');
  const r = await fetch(base + '/' + product + '/token/', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Ocp-Apim-Subscription-Key': key }
  });
  if (!r.ok) throw new Error('MoMo login failed (' + r.status + ')');
  const data = await r.json();
  tokenCache[product] = { token: data.access_token, expires: Date.now() + ((data.expires_in || 3600) - 60) * 1000 };
  return data.access_token;
}

const products = {
  collection: () => ({
    product: 'collection',
    key: process.env.MOMO_COLLECTION_KEY,
    user: process.env.MOMO_COLLECTION_USER,
    secret: process.env.MOMO_COLLECTION_SECRET
  }),
  disbursement: () => ({
    product: 'disbursement',
    key: process.env.MOMO_DISBURSE_KEY,
    user: process.env.MOMO_DISBURSE_USER,
    secret: process.env.MOMO_DISBURSE_SECRET
  })
};

async function headersFor(p, extra) {
  const token = await getToken(p.product, p.key, p.user, p.secret);
  return Object.assign({
    Authorization: 'Bearer ' + token,
    'X-Target-Environment': env,
    'Ocp-Apim-Subscription-Key': p.key
  }, extra || {});
}

function body(amountPesewas, phone, note, partyField) {
  return JSON.stringify({
    amount: (Number(amountPesewas) / 100).toFixed(2),
    currency,
    externalId: crypto.randomUUID(),
    [partyField]: { partyIdType: 'MSISDN', partyId: phone },
    payerMessage: note,
    payeeNote: note
  });
}

// Ask a member to pay. They approve on their phone.
async function requestPayment(phone, amountPesewas, note) {
  const reference = crypto.randomUUID();
  if (isMock) return reference;
  const p = products.collection();
  const r = await fetch(base + '/collection/v1_0/requesttopay', {
    method: 'POST',
    headers: await headersFor(p, { 'X-Reference-Id': reference, 'Content-Type': 'application/json' }),
    body: body(amountPesewas, phone, note, 'payer')
  });
  if (r.status !== 202) throw new Error('MoMo payment request failed (' + r.status + ')');
  return reference;
}

// Check whether the member approved. Returns PENDING, SUCCESSFUL or FAILED.
async function paymentStatus(reference) {
  if (isMock) return 'SUCCESSFUL';
  const p = products.collection();
  const r = await fetch(base + '/collection/v1_0/requesttopay/' + reference, { headers: await headersFor(p) });
  if (!r.ok) return 'PENDING';
  return (await r.json()).status;
}

// Send money (a pot or a deposit refund) to a member.
async function sendPayout(phone, amountPesewas, note) {
  const reference = crypto.randomUUID();
  if (isMock) return reference;
  const p = products.disbursement();
  const r = await fetch(base + '/disbursement/v1_0/transfer', {
    method: 'POST',
    headers: await headersFor(p, { 'X-Reference-Id': reference, 'Content-Type': 'application/json' }),
    body: body(amountPesewas, phone, note, 'payee')
  });
  if (r.status !== 202) throw new Error('MoMo payout failed (' + r.status + ')');
  return reference;
}

// Check whether a payout or refund arrived. Returns PENDING, SUCCESSFUL or FAILED.
async function payoutStatus(reference) {
  if (isMock) return 'SUCCESSFUL';
  const p = products.disbursement();
  const r = await fetch(base + '/disbursement/v1_0/transfer/' + reference, { headers: await headersFor(p) });
  if (!r.ok) return 'PENDING';
  return (await r.json()).status;
}

module.exports = { requestPayment, paymentStatus, sendPayout, payoutStatus, isMock, env };
