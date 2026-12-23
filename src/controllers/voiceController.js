'use strict';

/**
 * The bank's telephone line, as Telnyx drives it.
 *
 * A caller rings the bank's number, keys in the last four digits of their
 * account number and the month and day of their birthday, and is read the
 * balance. Telnyx runs the call by POSTing here and reading back TeXML; each
 * answer names the URL for the next step, and the state of the call travels in
 * that URL, sealed (src/bank/voice.js).
 *
 * Eight keys, not eighteen. That is the whole point of the shorter form - it
 * is what somebody can do from memory, one-handed, in a car park - and it is
 * also a much smaller secret than a full account number and a full date of
 * birth. Four digits and a day of the year is around twenty-two bits, and an
 * attacker is not guessing at one named customer but at any customer at all,
 * so the odds improve with every account the bank opens. What makes that
 * tolerable is below: three tries a call, a lockout on the exact digits keyed
 * in as well as on the calling number, and a refusal to answer at all when the
 * digits fit more than one person.
 *
 * Three things stand between that and a balance oracle anyone can grind:
 *
 *   1. the Telnyx signature, so a "call" means one Telnyx actually received
 *      and not a POST from anywhere;
 *   2. three tries a call, and a short lockout on both the calling number and
 *      the exact digits keyed in, so a line of guesses does not survive
 *      hanging up and ringing again;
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
const sms = require('../bank/sms');
const voice = require('../bank/voice');
const config = require('../utils/config');
const telnyx = require('../utils/telnyxSignature');
const { BANK, ACCOUNT_TYPES } = require('../bank/constants');

const { xmlEscape } = voice;

/**
 * Wrong answers before a caller is set aside, and for how long.
 *
 * Four, not six, since the line went to eight keys: the shorter form is worth
 * fewer free guesses. Two calls' worth, so a caller who fumbles a whole call
 * and rings straight back still gets one more go.
 */
const LOCKOUT_FAILURES = 4;
const LOCKOUT_MS = 30 * 60 * 1000;

/**
 * Callers who withhold their number share one bucket.
 *
 * A lockout per calling number is the main thing between this line and someone
 * working through four-digit endings, and it does nothing for a caller with no
 * number to lock. Rather than turn those callers away - plenty of people
 * withhold their number and a few carriers lose it - they are counted
 * together, so withholding is a way of joining the queue for the lockout
 * rather than a way around it.
 */
const ANONYMOUS = 'anonymous-caller';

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
  // "four", not "4": the length is read aloud, and a synthesised voice handed
  // a numeral has to guess whether it is a count or a number being dictated.
  const prompt = `${intro ? `${intro} ` : ''}Please key in the last ${voice.integerToWords(voice.ACCOUNT_LAST4)} digits of your account number.`;
  texml(res, gather({
    step: 'account',
    state: { callId: call.id, from: call.from, attempts, phase: 'account' },
    digits: voice.ACCOUNT_LAST4,
    prompt,
  }));
}

function askForBirthday(res, state) {
  texml(res, gather({
    step: 'birthday',
    state: { ...state, phase: 'birthday' },
    digits: voice.BIRTHDAY_DIGITS,
    // Month first, because this is a US bank; voice.readBirthday takes the
    // other order too, so a caller who keys the day first is not turned away.
    // The year is not asked for - see readBirthday for why.
    prompt: 'Thank you. Now key in your date of birth as four digits: two for the month and two for the day.',
  }));
}

/**
 * One wrong answer.
 *
 * The caller is told only that it did not match - never which half was wrong,
 * which would turn the line into a way of testing account numbers on their own.
 */
function wrongAnswer(res, state, call) {
  noteFailure(call.from || ANONYMOUS, guessKey(state));
  const attempts = Number(state.attempts || 0) + 1;
  if (attempts >= voice.MAX_ATTEMPTS) {
    return hangUp(res, 'We could not match those details. For your security, please use online banking or email us. Goodbye.');
  }
  return askForAccount(res, call, attempts, 'Those details did not match.');
}

/* --------------------------------------------------------------- lookups --- */

/**
 * The lockout key for the account digits a caller is working on.
 *
 * The last four only, deliberately not the birthday as well. Somebody grinding
 * this line picks an ending and tries birthdays against it, so counting per
 * ending is what sees that happening; counting per ending-and-birthday would
 * hand out a fresh allowance with every guess and catch nobody.
 *
 * The cost is that four wrong answers can put one ending out of reach of the
 * telephone for half an hour, for everybody whose account ends that way. That
 * is a real but small harm - online banking, the app and the staff are all
 * still there - and it is worth paying to stop the enumeration.
 */
const guessKey = (state) => (state.last4 ? `digits:${state.last4}` : '');

/**
 * The accounts behind four digits and a birthday.
 *
 * A full account number named one account. Four digits do not: in a bank of
 * any size, plenty of accounts end the same way, and some of those will share
 * a birthday with each other. So this returns a list, and the caller above
 * decides what to do about its length.
 *
 * Both halves still have to be right, and both the account and the customer
 * have to be in good standing. A closed account, or a suspended customer, is
 * the same answer as digits that match nothing: an empty list.
 *
 * `callerNumber` is not a credential and is never treated as one - caller ID
 * is forgeable, and a line that trusted it would be worse than one that
 * ignored it. It is only used to break a tie, below.
 */
async function findAccounts(last4, birthdays, callerNumber) {
  const suffix = String(last4 || '');
  const accounts = (await db.accounts.find({ status: 'active' }))
    .filter((account) => String(account.account_number || '').endsWith(suffix));
  if (!accounts.length) return [];

  const users = new Map();
  const userFor = async (id) => {
    if (!users.has(id)) users.set(id, await db.users.findById(id));
    return users.get(id);
  };

  const matches = [];
  for (const account of accounts) {
    const user = await userFor(account.user_id);
    if (!user || user.status !== 'active') continue;
    if (!birthdays.includes(voice.birthdayOf(user.date_of_birth))) continue;
    matches.push({ account, user });
  }
  if (matches.length < 2) return matches;

  /*
   * More than one. Before giving up, see whether the call is coming from a
   * number one of these customers has on file - a customer ringing from their
   * own mobile is the ordinary case, and it settles the tie honestly.
   *
   * This narrows; it never widens. A forged caller ID can only pick out an
   * account that already matched the digits keyed in, so it buys an attacker
   * nothing they did not already have.
   */
  const from = sms.toE164(callerNumber);
  if (!from) return matches;
  const onFile = matches.filter(({ user }) => (
    sms.toE164(user.mobile) === from || sms.toE164(user.phone) === from
  ));
  return onFile.length === 1 ? onFile : matches;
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
      if (lockedOut(call.from || ANONYMOUS)) {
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
      if (digits.length !== voice.ACCOUNT_LAST4) return wrongAnswer(res, state, sealedCall);
      return askForBirthday(res, { ...state, last4: digits });
    }

    if (step === 'birthday') {
      const birthdays = voice.readBirthday(digits);
      if (!birthdays.length) return wrongAnswer(res, state, sealedCall);

      // The digits are only a lockout key once both halves are in: keying four
      // digits and hanging up should not be able to set anyone's account aside.
      const guessed = { ...state, birthday: birthdays[0] };
      if (lockedOut(sealedCall.from || ANONYMOUS, guessKey(guessed))) {
        return hangUp(res, 'These details have been set aside for your security. Please use online banking or email us. Goodbye.');
      }

      let matches;
      try {
        matches = await findAccounts(state.last4, birthdays, sealedCall.from);
      } catch (err) {
        console.error('[rockfield] voice balance lookup failed:', err.message);
        return hangUp(res, 'We cannot reach your account right now. Please try again later. Goodbye.');
      }

      if (!matches.length) return wrongAnswer(res, guessed, sealedCall);

      /*
       * Four digits and a birthday fitting more than one customer is the price
       * of the shorter form, and the only safe answer is to stop. Reading out
       * the first match would eventually read somebody their neighbour's
       * balance, and asking a follow-up question to tell them apart would hand
       * a caller a way to go fishing for whatever that question asked about.
       *
       * It is not counted as a wrong answer: these details were, as far as the
       * line can tell, right.
       */
      if (matches.length > 1) {
        await audit.log({
          action: 'voice.ambiguous', category: 'security', severity: 'warning', req,
          detail: `Account ending ${state.last4} with that birthday fits ${matches.length} customers; nothing was read out`,
          meta: { from: sealedCall.from || '', callId: sealedCall.id || '' },
        }).catch(() => {});
        return hangUp(res, 'Those details match more than one account, so we cannot read a balance out on this line. '
          + 'Please use online banking, or speak to us, and we will help. Goodbye.');
      }

      const found = matches[0];

      let spoken;
      try {
        spoken = balanceLines(found.account);
      } catch (err) {
        console.error('[rockfield] voice balance could not be spoken:', err.message);
        return hangUp(res, 'We cannot read your balance out right now. Please try again later. Goodbye.');
      }

      clearFailures(sealedCall.from || ANONYMOUS, guessKey(guessed));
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
