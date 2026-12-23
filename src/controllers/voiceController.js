'use strict';

/**
 * The bank's telephone line, as Telnyx drives it.
 *
 * A caller rings the bank's number, keys in their account number and their
 * date of birth, and is read the balance. Telnyx runs the call by POSTing here
 * and reading back TeXML; each answer names the URL for the next step, and the
 * state of the call travels in that URL, sealed (src/bank/voice.js).
 *
 * Three things stand between that and a balance oracle anyone can grind:
 *
 *   1. the Telnyx signature, so a "call" means one Telnyx actually received
 *      and not a POST from anywhere;
 *   2. three tries a call, and a short lockout per account number and per
 *      calling number, so a line of guesses does not survive hanging up and
 *      ringing again;
 *   3. an activity row and an alert to the customer every time a balance is
 *      read out, so a disclosure down the telephone leaves the same trail as
 *      one made anywhere else.
 *
 * It reads through the bank's own data layer rather than querying Supabase, so
 * it answers on a file-backed deployment exactly as it does on a hosted one.
 */

const { db } = require('../bank/db');
const audit = require('../bank/audit');
const alerts = require('../bank/alerts');
const settings = require('../bank/settings');
const voice = require('../bank/voice');
const config = require('../utils/config');
const telnyx = require('../utils/telnyxSignature');
const { BANK, ACCOUNT_TYPES } = require('../bank/constants');

const { xmlEscape } = voice;

/** Wrong answers before a number is set aside, and for how long. */
const LOCKOUT_FAILURES = 6;
const LOCKOUT_MS = 30 * 60 * 1000;

/**
 * Who has been guessing, keyed by calling number and by account number.
 *
 * In memory, like the HTTP rate limiter beside it, and for the same reason:
 * it is one process. A deployment spread over several would want this in the
 * store, and the shape below is what it would move to.
 */
const failures = new Map();

function noteFailure(...keys) {
  const now = Date.now();
  keys.filter(Boolean).forEach((rawKey) => {
    const key = String(rawKey);
    const record = failures.get(key);
    if (!record || record.until <= now) {
      failures.set(key, { count: 1, until: now + LOCKOUT_MS });
      return;
    }
    record.count += 1;
    record.until = now + LOCKOUT_MS;
  });
}

function lockedOut(...keys) {
  const now = Date.now();
  return keys.filter(Boolean).some((rawKey) => {
    const record = failures.get(String(rawKey));
    if (!record) return false;
    if (record.until <= now) {
      failures.delete(String(rawKey));
      return false;
    }
    return record.count >= LOCKOUT_FAILURES;
  });
}

function clearFailures(...keys) {
  keys.filter(Boolean).forEach((key) => failures.delete(String(key)));
}

// Evicting as we go would need a timer per key; one sweep does for all of them.
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of failures) if (record.until <= now) failures.delete(key);
}, LOCKOUT_MS).unref();

/* ----------------------------------------------------------------- TeXML --- */

const say = (text) => `<Say voice="${process.env.TELNYX_VOICE || 'Polly.Joanna'}">${xmlEscape(text)}</Say>`;

function texml(res, verbs) {
  // 200 even when the call is being ended: the status is Telnyx's answer about
  // the webhook, not the bank's answer to the caller.
  res.status(200).type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?><Response>${verbs}</Response>`);
}

const hangUp = (res, message) => texml(res, `${message ? say(message) : ''}<Hangup/>`);

/** The URL Telnyx should post the next keypress to, carrying the sealed call. */
function nextUrl(step, state) {
  const url = new URL('/api/telnyx/voice', config.baseUrl());
  url.searchParams.set('step', step);
  url.searchParams.set('state', voice.seal(state, process.env.BANK_ENCRYPTION_KEY));
  return url.toString();
}

function gather({ step, state, digits, prompt }) {
  const action = xmlEscape(nextUrl(step, state));
  return `<Gather input="dtmf" numDigits="${digits}" timeout="10" finishOnKey="#" action="${action}" method="POST">`
    + `${say(prompt)}</Gather>`
    + `${say('We did not hear anything. Goodbye.')}<Hangup/>`;
}

/* --------------------------------------------------------------- prompts --- */

async function bankName() {
  try {
    return (await settings.get()).bankName || BANK.name;
  } catch (err) {
    return BANK.name;
  }
}

function askForAccount(res, call, attempts, intro = '') {
  // "ten", not "10": the length is read aloud, and a synthesised voice handed
  // a numeral has to guess whether it is a count or a number being dictated.
  const prompt = `${intro ? `${intro} ` : ''}Please key in your ${voice.integerToWords(voice.ACCOUNT_DIGITS)} digit account number, then press pound.`;
  texml(res, gather({
    step: 'account',
    state: { callId: call.id, from: call.from, attempts, phase: 'account' },
    digits: voice.ACCOUNT_DIGITS,
    prompt,
  }));
}

function askForDateOfBirth(res, state) {
  texml(res, gather({
    step: 'dob',
    state: { ...state, phase: 'dob' },
    digits: voice.DOB_DIGITS,
    // Month first, because this is a US bank; voice.readDateOfBirth takes the
    // other order too, so a caller who keys the day first is not turned away.
    prompt: 'Thank you. Now key in your date of birth as eight digits: two for the month, two for the day, and four for the year.',
  }));
}

/**
 * One wrong answer.
 *
 * The caller is told only that it did not match - never which half was wrong,
 * which would turn the line into a way of testing account numbers on their own.
 */
function wrongAnswer(res, state, call) {
  noteFailure(call.from, state.accountNumber);
  const attempts = Number(state.attempts || 0) + 1;
  if (attempts >= voice.MAX_ATTEMPTS) {
    return hangUp(res, 'We could not match those details. For your security, please use online banking or email us. Goodbye.');
  }
  return askForAccount(res, call, attempts, 'Those details did not match.');
}

/* --------------------------------------------------------------- lookups --- */

/**
 * The account behind an account number and a date of birth, or null.
 *
 * Both have to be right and both have to belong to an account and a customer
 * in good standing. A closed or suspended customer, or a closed account, is
 * the same answer as a wrong number: nothing.
 */
async function findAccount(accountNumber, dates) {
  const account = await db.accounts.findOne({ account_number: accountNumber });
  if (!account || account.status !== 'active') return null;
  const user = await db.users.findById(account.user_id);
  if (!user || user.status !== 'active') return null;
  const dob = String(user.date_of_birth || '').trim();
  if (!dob || !dates.includes(dob)) return null;
  return { account, user };
}

/** What the line reads out, and in what order. */
function balanceLines(account) {
  const type = ACCOUNT_TYPES[account.type] || {};
  // Spoken mid-sentence, so the label is lower case and carries the word
  // "account" unless it already says what it is: "your checking account",
  // "your certificate of deposit", not "your Checking".
  const label = String(type.label || 'account').toLowerCase();
  const name = /\b(account|card|loan|mortgage|deposit|ira)\b/.test(label) ? label : `${label} account`;
  const last4 = String(account.account_number || '').slice(-4);
  const lines = [`Your ${name} ending ${voice.digitsToWords(last4)} has a balance of ${voice.moneyToWords(account.balance)}.`];
  // Available is the number that answers "can I spend it", and it differs from
  // the balance exactly when something is on hold - which is when a caller most
  // needs to hear it.
  if (Number.isSafeInteger(Number(account.available_balance)) && Number(account.available_balance) !== Number(account.balance)) {
    lines.push(`The amount available to spend is ${voice.moneyToWords(account.available_balance)}.`);
  }
  return lines.join(' ');
}

/* ---------------------------------------------------------------- handler --- */

/** Telnyx sends form posts; some accounts are configured for JSON. Take both. */
function callFrom(req) {
  const body = req.body || {};
  const pick = (...names) => {
    for (const name of names) {
      const value = body[name];
      if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200);
    }
    return '';
  };
  return {
    id: pick('CallSid', 'call_sid', 'CallControlId', 'call_control_id'),
    from: pick('From', 'from', 'Caller'),
    direction: pick('Direction', 'direction'),
  };
}

/**
 * Whether this request really came from Telnyx.
 *
 * Without a public key the line is closed, the way the inbound mail webhook is
 * closed without its secret. TELNYX_VOICE_ALLOW_UNSIGNED exists so the line can
 * be exercised from a laptop, and refuses to work anywhere that looks deployed.
 */
function checkSignature(req) {
  const key = process.env.TELNYX_PUBLIC_KEY || '';
  const result = telnyx.verify(key, req.headers, req.rawBody);
  if (result.ok) return { ok: true };
  const unsigned = /^(1|true|yes|on)$/i.test(String(process.env.TELNYX_VOICE_ALLOW_UNSIGNED || ''));
  if (unsigned && !config.isDeployed()) return { ok: true, unverified: true };
  return result;
}

async function handle(req, res) {
  try {
    if (!process.env.BANK_ENCRYPTION_KEY) {
      console.error('[rockfield] voice line: BANK_ENCRYPTION_KEY is not set, so a call cannot be held between steps');
      return hangUp(res, 'This line is not available right now. Please try again later. Goodbye.');
    }

    const signature = checkSignature(req);
    if (!signature.ok) {
      console.warn('[rockfield] voice webhook rejected:', signature.reason);
      // Not TeXML: nothing is on the telephone to hear it, and a provider's
      // delivery log is where this is actually read.
      return res.status(401).json({
        error: 'invalid_signature',
        reason: signature.reason,
        message: 'Telnyx webhook signature could not be verified. Set TELNYX_PUBLIC_KEY to the key on the application page.',
      });
    }

    const step = String(req.query.step || 'start');
    const call = callFrom(req);
    const digits = String((req.body && (req.body.Digits || req.body.digits)) || '').replace(/\D/g, '');

    if (step === 'start') {
      if (!call.id) return hangUp(res, 'We cannot take this call. Goodbye.');
      if (call.direction && !/^inbound$/i.test(call.direction)) return hangUp(res, 'We cannot take this call. Goodbye.');
      if (lockedOut(call.from)) {
        await audit.log({
          action: 'voice.locked_out', category: 'security', severity: 'warning', req,
          detail: `Too many failed telephone verifications from ${call.from || 'an unknown number'}`,
        });
        return hangUp(res, 'This number has been set aside for your security. Please use online banking or email us. Goodbye.');
      }
      return askForAccount(res, call, 0, `Welcome to ${await bankName()}.`);
    }

    const state = voice.open(req.query.state, call.id, process.env.BANK_ENCRYPTION_KEY);
    if (!state || state.phase !== step) {
      return hangUp(res, 'We could not follow that. Please call again. Goodbye.');
    }
    // The calling number travels sealed with the rest of the call, so a later
    // step cannot be made to look as if it came from somewhere else.
    const sealedCall = { id: state.callId, from: state.from || call.from, direction: call.direction };

    if (step === 'account') {
      if (digits.length !== voice.ACCOUNT_DIGITS) return wrongAnswer(res, state, sealedCall);
      return askForDateOfBirth(res, { ...state, accountNumber: digits });
    }

    if (step === 'dob') {
      if (lockedOut(sealedCall.from, state.accountNumber)) {
        return hangUp(res, 'These details have been set aside for your security. Please use online banking or email us. Goodbye.');
      }

      const dates = voice.readDateOfBirth(digits);
      if (!dates.length) return wrongAnswer(res, state, sealedCall);

      let found;
      try {
        found = await findAccount(state.accountNumber, dates);
      } catch (err) {
        console.error('[rockfield] voice balance lookup failed:', err.message);
        return hangUp(res, 'We cannot reach your account right now. Please try again later. Goodbye.');
      }
      if (!found) return wrongAnswer(res, state, sealedCall);

      let spoken;
      try {
        spoken = balanceLines(found.account);
      } catch (err) {
        console.error('[rockfield] voice balance could not be spoken:', err.message);
        return hangUp(res, 'We cannot read your balance out right now. Please try again later. Goodbye.');
      }

      clearFailures(sealedCall.from, state.accountNumber);
      await onDisclosure(req, found, sealedCall);

      const action = xmlEscape(nextUrl('more', { callId: sealedCall.id, from: sealedCall.from, attempts: 0, phase: 'more' }));
      return texml(res, `${say(spoken)}`
        + `<Gather input="dtmf" numDigits="1" timeout="8" action="${action}" method="POST">`
        + `${say('For another account, press one. Otherwise you may hang up.')}</Gather>`
        + `${say(`Thank you for banking with ${await bankName()}. Goodbye.`)}<Hangup/>`);
    }

    if (step === 'more') {
      if (digits === '1') return askForAccount(res, sealedCall, 0, '');
      return hangUp(res, `Thank you for banking with ${await bankName()}. Goodbye.`);
    }

    return hangUp(res, 'We cannot take this call. Goodbye.');
  } catch (err) {
    console.error('[rockfield] voice handler failed:', err.message);
    return hangUp(res, 'We cannot take this call right now. Please try again later. Goodbye.');
  }
}

/**
 * A balance read out over the telephone is a disclosure, so it is recorded and
 * the customer is told - the same as a sign-in from a new device. Neither is
 * allowed to fail the call: the caller already has the number.
 */
async function onDisclosure(req, { account, user }, call) {
  const last4 = String(account.account_number || '').slice(-4);
  const from = call.from || 'a withheld number';
  try {
    await audit.log({
      action: 'voice.balance_read', category: 'security', severity: 'notice', req,
      userId: user.id,
      actor: { id: user.id, email: user.email, role: 'system' },
      channel: 'phone',
      detail: `Balance of account ending ${last4} read out to ${from}`,
      meta: { accountId: account.id, from: call.from || '', callId: call.id || '' },
    });
  } catch (err) {
    console.warn('[rockfield] voice: activity row failed:', err.message);
  }
  try {
    await alerts.notifyUser(user, 'phone_balance', {
      subject: 'Your balance was read out over the telephone',
      heading: 'A balance was given out by telephone',
      intro: `Somebody passed your details on our automated line and was told the balance of the account ending ${last4}.`,
      rows: [['Account', `ending ${last4}`], ['Called from', from], ['When', new Date().toUTCString()]],
      footNote: 'If this was not you, change your online banking password and contact us straight away.',
    });
  } catch (err) {
    console.warn('[rockfield] voice: alert failed:', err.message);
  }
}

module.exports = { handle };
