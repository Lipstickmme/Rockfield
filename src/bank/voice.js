'use strict';

/**
 * The telephone line: what it says, and how it remembers where a call is up to.
 *
 * Everything here is pure, so the parts that are easy to get quietly wrong -
 * reading a balance aloud, reading a date of birth off a keypad, carrying a
 * half-finished call from one webhook to the next - can be tested without a
 * telephone.
 *
 * Telnyx drives a call by POSTing to a URL and reading back the TeXML it
 * answers with. Each answer names the next URL, and nothing is kept between
 * them, so the state of the call travels in that URL. It is sealed with
 * AES-256-GCM under the bank's encryption key: the caller's browser - or
 * anyone who can see the URL - can neither read it nor change it, and a
 * tampered token decodes to nothing rather than to a different account.
 */

const crypto = require('crypto');

/** How long a sealed step stays good. A call does not last fifteen minutes. */
const STATE_TTL_MS = 15 * 60 * 1000;
/** Tries at the account number and date of birth before the call is ended. */
const MAX_ATTEMPTS = 3;
/**
 * What the caller keys in: the last four of the account number, then the month
 * and day of their birthday. Eight keys in total, down from eighteen.
 *
 * Shorter is friendlier and it is what people can do from memory at a bus
 * stop, but it is a smaller secret and the line is built around knowing that:
 * see findAccount and the lockout in the controller.
 */
const ACCOUNT_LAST4 = 4;
const BIRTHDAY_DIGITS = 4;
// The steps a sealed call may claim to be at. A state naming anything else is
// refused outright, which is why a new step has to be added here as well as to
// the handler - 'menu' was, and every call ended on "we could not follow that"
// until it was.
const PHASES = ['menu', 'account', 'birthday', 'more'];

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
  'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion'];

/* ------------------------------------------------------------- speaking --- */

const xmlEscape = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
}[c]));

/**
 * A whole number in words.
 *
 * Spoken rather than printed because a text-to-speech voice handed "52400.50"
 * reads it as a number of some kind and the caller has to guess which. Written
 * out, there is nothing to guess.
 */
function integerToWords(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 1e15) {
    throw new Error('That number is outside the range this line can speak');
  }
  if (value < 20) return ONES[value];
  if (value < 100) return `${TENS[Math.floor(value / 10)]}${value % 10 ? `-${ONES[value % 10]}` : ''}`;
  if (value < 1000) {
    const rest = value % 100;
    return `${ONES[Math.floor(value / 100)]} hundred${rest ? ` ${integerToWords(rest)}` : ''}`;
  }
  const groups = [];
  let left = value;
  let scale = 0;
  while (left > 0) {
    const group = left % 1000;
    if (group) groups.unshift(`${integerToWords(group)}${SCALES[scale] ? ` ${SCALES[scale]}` : ''}`);
    left = Math.floor(left / 1000);
    scale += 1;
  }
  return groups.join(', ');
}

/** An amount in cents, as a person would say it. */
function moneyToWords(cents) {
  const amount = Number(cents);
  if (!Number.isSafeInteger(amount)) throw new Error('That balance is not a whole number of cents');
  const absolute = Math.abs(amount);
  const dollars = Math.floor(absolute / 100);
  const rest = absolute % 100;
  return `${amount < 0 ? 'negative ' : ''}${integerToWords(dollars)} ${dollars === 1 ? 'dollar' : 'dollars'}`
    + ` and ${integerToWords(rest)} ${rest === 1 ? 'cent' : 'cents'}`;
}

/** "two nine five eight" - digits one at a time, which is how they are heard. */
const digitsToWords = (digits) => String(digits || '').split('').map((d) => (ONES[Number(d)] || d)).join(' ');

/* ----------------------------------------------------------- the keypad --- */

/**
 * A birthday off four keys.
 *
 * Returns every reading of those digits that is a real day of a real year,
 * because the one thing a caller will not do reliably is remember whether the
 * bank asked for the month or the day first. The line asks month first, as a
 * US bank would; 1708 can only be day first and is taken that way rather than
 * refused. The ambiguous ones - 0304 is both the third of April and the fourth
 * of March - are tried both ways against what we already hold, which gives
 * nothing away: the date is being checked, not read back.
 *
 * The year is not asked for. It is the part of a date of birth people are
 * least willing to key into a telephone, and it buys about six bits against
 * someone guessing while costing every honest caller four more presses.
 */
function readBirthday(digits) {
  const value = String(digits || '');
  if (!/^\d{4}$/.test(value)) return [];
  const a = Number(value.slice(0, 2));
  const b = Number(value.slice(2, 4));
  const out = [];
  const add = (month, day) => {
    if (month < 1 || month > 12 || day < 1) return;
    // 2000 is a leap year, so the 29th of February is a birthday here.
    if (day > new Date(Date.UTC(2000, month, 0)).getUTCDate()) return;
    const key_ = `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!out.includes(key_)) out.push(key_);
  };
  add(a, b); // month first, as asked for
  add(b, a); // day first, as half the world writes it
  return out;
}

/** The month and day of a stored date of birth, as readBirthday writes them. */
function birthdayOf(dateOfBirth) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateOfBirth || '').trim());
  return match ? `${match[2]}-${match[3]}` : '';
}

/* ---------------------------------------------------------- call memory --- */

function key(secret) {
  const value = String(secret || '');
  if (!value) throw new Error('BANK_ENCRYPTION_KEY is needed before the telephone line can hold a call');
  return crypto.createHash('sha256').update('rockfield-voice-state-v1\0').update(value).digest();
}

/** Seal a step of the call into something safe to put in a URL. */
function seal(state, secret, now = Date.now()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ ...state, expiresAt: now + STATE_TTL_MS }), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/**
 * Open a sealed step, or return null.
 *
 * Null for anything that is not exactly what we sealed for this call: a
 * different call, an expired one, a phase we do not have, an account number
 * that is not ten digits. Nothing here distinguishes "tampered" from "stale",
 * because the caller is told the same thing either way.
 */
function open(token, callId, secret, now = Date.now()) {
  if (typeof token !== 'string' || !token || token.length > 2048) return null;
  try {
    const packed = Buffer.from(token, 'base64url');
    if (packed.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(secret), packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    const state = JSON.parse(
      Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8')
    );
    if (state.callId !== callId) return null;
    if (!Number.isFinite(state.expiresAt) || state.expiresAt < now) return null;
    if (!PHASES.includes(state.phase)) return null;
    if (!Number.isInteger(state.attempts) || state.attempts < 0 || state.attempts > MAX_ATTEMPTS) return null;
    if (state.phase === 'birthday' && !new RegExp(`^\\d{${ACCOUNT_LAST4}}$`).test(state.last4 || '')) return null;
    return state;
  } catch (err) {
    return null;
  }
}

module.exports = {
  STATE_TTL_MS,
  MAX_ATTEMPTS,
  ACCOUNT_LAST4,
  BIRTHDAY_DIGITS,
  xmlEscape,
  integerToWords,
  moneyToWords,
  digitsToWords,
  readBirthday,
  birthdayOf,
  seal,
  open,
};
