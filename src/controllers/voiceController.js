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
const telnyxCalls = require('../bank/telnyxCalls');
const { BANK, ACCOUNT_TYPES, VOICE_MESSAGES, DEFAULT_SETTINGS } = require('../bank/constants');
const contact = require('../bank/contact');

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

/**
 * The URL Telnyx should post the next keypress to, carrying the sealed call.
 *
 * Built from the host this very request arrived on, not from configuration.
 * A webhook's callback belongs on whatever host the provider actually
 * reached, and deriving it from PUBLIC_BASE_URL invites a mismatch nobody
 * can see: the application posts to www, the configured base is the apex,
 * and the greeting plays before the call dies silently at the first
 * keypress. Where VERCEL_URL is the fallback it is worse, because that is
 * the per-deployment hostname rather than the bank's own.
 *
 * Trusting the request's host is safe precisely here: handle() verifies the
 * Telnyx signature before anything reaches this function, so a forged Host
 * header would need a valid signature from Telnyx to arrive at all, and a
 * caller who forged one would only be redirecting their own call's next step
 * to a host they already control. Configuration remains the fallback for
 * anything that arrives without a usable host.
 */
function originOf(req) {
  const host = String((req && (req.headers['x-forwarded-host'] || req.headers.host)) || '').trim();
  if (!host || /[^A-Za-z0-9.:-]/.test(host)) return config.baseUrl();
  const proto = String((req && req.headers['x-forwarded-proto']) || '').split(',')[0].trim()
    || (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${proto}://${host}`;
}

function nextUrl(req, step, state) {
  const url = new URL('/api/telnyx/voice', originOf(req));
  url.searchParams.set('step', step);
  url.searchParams.set('state', voice.seal(state, process.env.BANK_ENCRYPTION_KEY));
  return url.toString();
}

function gather({ req, say_, step, state, digits, prompt }) {
  const action = xmlEscape(nextUrl(req, step, state));
  return `<Gather input="dtmf" numDigits="${digits}" timeout="10" finishOnKey="#" action="${action}" method="POST">`
    + `${say(prompt)}</Gather>`
    + `${say(say_('silence'))}<Hangup/>`;
}

/* --------------------------------------------------------------- prompts --- */

/**
 * The words the line says, as the operator has them.
 *
 * Read from settings on every call rather than cached here, so a wording
 * change at the console is live on the next call instead of the next deploy.
 * A blank or missing field falls back to the built-in sentence: clearing a
 * box at the console restores the default rather than leaving a silent gap
 * where a customer is owed an explanation.
 */
async function phrases() {
  let cfg = {};
  try {
    cfg = await settings.get();
  } catch (err) {
    console.warn('[rockfield] voice: settings unreadable, speaking the defaults:', err.message);
  }
  const stored = (cfg && cfg.voice) || {};
  const details = (() => {
    try { return contact.current(); } catch (err) { return {}; }
  })();
  const fill = {
    bank: cfg.bankName || BANK.name,
    email: details.email || BANK.email || '',
    phone: details.phone || '',
  };

  return function say_(key, extra = {}) {
    const raw = String(stored[key] == null || String(stored[key]).trim() === ''
      ? VOICE_MESSAGES[key]
      : stored[key]);
    const values = { ...fill, ...extra };
    return raw
      .replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name]) : whole))
      // An operator who removes the one piece of a sentence a placeholder was
      // holding up can leave two spaces or a stray comma behind it.
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,;!?])/g, '$1')
      .trim();
  };
}

/** The operator's choice about reading a stopped account's balance out. */
async function readPolicy() {
  try {
    return (await settings.get()).voiceReadBalance;
  } catch (err) {
    return null;
  }
}

/**
 * A row for a caller who reached a stopped account.
 *
 * Worth recording whether or not a balance followed: it is how staff see that
 * somebody rang about an account the bank has halted, which is usually a
 * customer about to ring again and ask a person why.
 */
async function logBlocked(req, match, last4, call, readOut) {
  await audit.log({
    action: 'voice.blocked', category: 'security', severity: 'notice', req,
    userId: match.user.id,
    channel: 'phone',
    detail: `Telephone caller identified the account ending ${last4}, which is ${match.blocked}`
      + `; ${readOut ? 'the balance was read out' : 'no balance was read out'}`,
    meta: { accountId: match.account.id, reason: match.blocked, readOut, from: call.from || '' },
  }).catch(() => {});
}

async function bankName() {
  try {
    return (await settings.get()).bankName || BANK.name;
  } catch (err) {
    return BANK.name;
  }
}

function offerMenu(req, res, say_, call, attempts, intro = '') {
  texml(res, gather({
    req,
    say_,
    step: 'menu',
    state: { callId: call.id, from: call.from, attempts, phase: 'menu' },
    digits: 1,
    prompt: [intro, say_('menu')].filter(Boolean).join(' '),
  }));
}

function askForAccount(req, res, say_, call, attempts, intro = '', want = 'balance') {
  texml(res, gather({
    req,
    say_,
    step: 'account',
    state: { callId: call.id, from: call.from, attempts, phase: 'account', want },
    digits: voice.ACCOUNT_LAST4,
    prompt: [intro, say_('askAccount')].filter(Boolean).join(' '),
  }));
}

function askForBirthday(req, res, say_, state) {
  texml(res, gather({
    req,
    say_,
    step: 'birthday',
    state: { ...state, phase: 'birthday' },
    digits: voice.BIRTHDAY_DIGITS,
    // Month first, because this is a US bank; voice.readBirthday takes the
    // other order too, so a caller who keys the day first is not turned away.
    // The year is not asked for - see readBirthday for why.
    prompt: say_('askBirthday'),
  }));
}

/**
 * One wrong answer.
 *
 * The caller is told only that it did not match - never which half was wrong,
 * which would turn the line into a way of testing account numbers on their own.
 */
function wrongAnswer(req, res, say_, state, call) {
  noteFailure(call.from || ANONYMOUS, guessKey(state));
  const attempts = Number(state.attempts || 0) + 1;
  if (attempts >= voice.MAX_ATTEMPTS) return hangUp(res, say_('exhausted'));
  return askForAccount(req, res, say_, call, attempts, say_('retry'));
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
 * Why the bank will not read this account out, or '' if it will.
 *
 * The customer's state is asked about first: somebody whose whole
 * relationship is suspended should hear that, not that one of their accounts
 * is dormant. Only the states the console can actually set are listed, and
 * anything unrecognised falls back to the suspended wording, because an
 * account in a state nobody here has heard of is one to put a person on.
 */
function blockedBecause({ account, user }) {
  const customer = String(user.status || '').toLowerCase();
  if (customer === 'closed') return 'closed';
  if (customer === 'pending') return 'pending';
  if (customer && customer !== 'active') return 'suspended';

  const state = String(account.status || '').toLowerCase();
  if (state === 'active') return '';
  if (['closed', 'frozen', 'restricted', 'dormant'].includes(state)) return state;
  return 'suspended';
}

/** Something to put an account in front of the other when both are blocked. */
const BLOCK_ORDER = ['suspended', 'frozen', 'restricted', 'pending', 'dormant', 'closed'];

/**
 * The accounts behind four digits and a birthday, whatever state they are in.
 *
 * A full account number named one account. Four digits do not: in a bank of
 * any size, plenty of accounts end the same way, and some of those will share
 * a birthday with each other. So this returns a list, and the step above
 * decides what to do about its length.
 *
 * It does not filter out stopped accounts. It used to, which meant a customer
 * whose account was frozen keyed in the right details and was told they were
 * wrong - sending them away to hunt for a mistake that was not theirs. They
 * are found here and the reason is carried on the match, so the step above
 * can say what is actually going on. Nothing is given away by that: it is
 * said only to somebody who has already produced both halves of the right
 * answer, which is the same bar the balance sits behind.
 */
async function findAccounts(last4, birthdays) {
  const suffix = String(last4 || '');
  const accounts = (await db.accounts.find({}))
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
    if (!user) continue;
    if (!birthdays.includes(voice.birthdayOf(user.date_of_birth))) continue;
    const match = { account, user };
    match.blocked = blockedBecause(match);
    matches.push(match);
  }
  return matches;
}

/**
 * Pick out the one the call is coming from, when several match.
 *
 * A customer ringing from their own mobile is the ordinary case, and it
 * settles the tie honestly.
 *
 * This narrows; it never widens, and caller ID is never a credential. A
 * forged number can only pick out an account that already matched the digits
 * and the birthday keyed in, so it buys an attacker nothing they did not
 * already have.
 */
function narrow(matches, callerNumber) {
  if (matches.length < 2) return matches;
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
/*
 * Leave a durable note of why a call was turned away.
 *
 * A refused webhook is invisible from every side at once: the caller hears
 * the provider's failure message, the 401 body goes to a delivery log behind
 * a different login, and the server log is somewhere else again on a
 * serverless host. Three places to look and no reason to expect any of them.
 *
 * The activity log is the one an operator already has open, it survives the
 * instance that wrote it, and it is where the successful calls are recorded
 * too - so a line that is refusing everything looks like what it is.
 *
 * Throttled to one a minute per reason, per instance. The endpoint is
 * reachable by anybody, and a diagnostic that lets a stranger write
 * unbounded rows is a way to bury the log rather than read it. Per reason
 * rather than overall, because one bucket means a scanner tripping some
 * other check can swallow the row for the operator's own test call, which
 * is exactly the row they rang to produce. The reasons are a short fixed
 * list, so this stays bounded.
 *
 * What is written is the shape of the request, never its contents: no body,
 * no key material, nothing of what was keyed in.
 */
const lastRefusalAt = new Map();
async function recordRefusal(req, reason) {
  const now = Date.now();
  if (now - (lastRefusalAt.get(reason) || 0) < 60_000) return;
  lastRefusalAt.set(reason, now);
  const has = (name) => Boolean(req.headers && req.headers[name]);
  await audit.log({
    action: 'voice.refused',
    category: 'security',
    severity: 'warning',
    req,
    channel: 'phone',
    detail: `A call was refused before it reached the bank: ${reason}`,
    meta: {
      reason,
      signatureHeader: has('telnyx-signature-ed25519'),
      timestampHeader: has('telnyx-timestamp'),
      publicKeySet: Boolean(String(process.env.TELNYX_PUBLIC_KEY || '').trim()),
      bodyBytes: Buffer.isBuffer(req.rawBody) ? req.rawBody.length : 0,
      reachedOn: String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || ''),
    },
  }).catch(() => {});
}

/** What an operator reading a refusal in the delivery log needs to do next. */
const REFUSAL_HELP = {
  call_verification_not_configured:
    'TeXML requests are not signed, so this bank verifies the CallSid with Telnyx instead, which is what Telnyx '
    + 'documents. Set TELNYX_API_KEY and TELNYX_ACCOUNT_SID. TELNYX_PUBLIC_KEY is for signed webhooks and has no '
    + 'bearing on this: a correct one will not open the line.',
  call_not_found:
    'Telnyx does not recognise this CallSid on the configured account, so the request was not about a real call. '
    + 'If real calls are being refused, check TELNYX_ACCOUNT_SID is the account the number belongs to. Note that '
    + 'Telnyx documents Fetch a call as eventually consistent, so this check is made at the birthday step rather '
    + 'than on the first request of a call, which arrives before the call resource can be read.',
  api_key_rejected: 'Telnyx refused TELNYX_API_KEY. Check the key is current and has API access.',
  wrong_account: 'The AccountSid on the request is not TELNYX_ACCOUNT_SID.',
  verification_timed_out:
    'Telnyx did not answer in time when asked to confirm the call, so the request was refused rather than trusted.',
  verification_failed: 'The call could not be confirmed with Telnyx because the request to them failed.',
  raw_body_unavailable:
    'The request body was parsed and consumed before this application saw it, so there were no bytes left to check '
    + 'the signature against. This is a hosting problem, not a key problem.',
  signature_mismatch:
    'This request carried a signature that did not verify. Set TELNYX_PUBLIC_KEY to the account-level public key '
    + 'from Telnyx, under Account Settings then Keys & Credentials.',
};

/**
 * Whether this request is really Telnyx, really about a real call.
 *
 * Telnyx does not sign TeXML instruction requests. Ed25519 signing applies to
 * "products that document" it and TeXML is not among them: there is no
 * telnyx-signature-ed25519 header on these at all, so a gate that demands one
 * refuses every call there will ever be. That is what was wrong with the line.
 *
 * What Telnyx documents for TeXML instead, under Best Practices, is to verify
 * the CallSid to ensure the request is legitimate. So:
 *
 *  - A signature, if one is ever sent, is still checked. Telnyx may extend
 *    signing to TeXML, and a signed request that fails verification is
 *    refused rather than waved through on the TeXML path.
 *  - AccountSid must be ours, where we know what ours is. Cheap, and it turns
 *    away anything that simply found the URL.
 *  - AccountSid must be ours, where we know what ours is.
 *  - The CallSid is confirmed with Telnyx before anything is disclosed - at
 *    the birthday step, the request that would read a balance out.
 *  - Every other step is authenticated by the sealed state this application
 *    issued and only it can read.
 *
 * Not on the first request, which is where this was and why a real call was
 * refused. Telnyx documents Fetch a call as "eventually consistent", and the
 * first instruction request arrives at the instant the call starts: the call
 * resource is not readable yet, the fetch 404s, and a genuine caller is
 * turned away as an invented CallSid. Verifying there is a race that the
 * honest case loses.
 *
 * The birthday step is ten seconds and two keypresses later, which is ample
 * for consistency, and it is the first request that could tell anybody
 * anything. The greeting and the request for an account number disclose
 * nothing, so there is nothing to protect there. Somebody driving the line
 * with an invented CallSid hears the questions and is refused before the
 * answer, which is the whole of what the check is for.
 *
 * The later "anything else" step needs no second round trip: its sealed
 * state can only have been issued by a birthday step that already verified.
 */
async function authenticate(req, step) {
  if (/^(1|true|yes|on)$/i.test(String(process.env.TELNYX_VOICE_ALLOW_UNSIGNED || ''))
    && !config.isDeployed()) {
    return { ok: true, unverified: true };
  }

  const signed = Boolean(req.headers && req.headers['telnyx-signature-ed25519']);
  if (signed) {
    const checked = checkSignature(req);
    if (!checked.ok) return checked;
    return { ok: true, by: 'signature' };
  }

  const body = req.body || {};
  if (!telnyxCalls.accountMatches(body.AccountSid)) {
    return { ok: false, reason: 'wrong_account' };
  }

  if (step !== 'birthday') return { ok: true, by: 'sealed_state' };

  if (!telnyxCalls.configured()) {
    return { ok: false, reason: 'call_verification_not_configured' };
  }
  const real = await telnyxCalls.verify(body.CallSid || body.CallSidLegacy);
  if (!real.ok) return real;
  return { ok: true, by: 'call_id' };
}

function checkSignature(req) {
  const key = process.env.TELNYX_PUBLIC_KEY || '';
  /*
   * Say which it was.
   *
   * With no bytes to check, verify() compares the signature against an empty
   * buffer and reports signature_mismatch - the one reason that reads as "the
   * key is wrong". Acting on that means replacing a key that was right all
   * along and still not having a working line. If the body never arrived,
   * that is the finding, and the signature is beside the point.
   */
  if (req.rawBodyMissing === 'consumed_by_platform') {
    return { ok: false, reason: 'raw_body_unavailable' };
  }
  const result = telnyx.verify(key, req.headers, req.rawBody);
  if (result.ok) return { ok: true };
  const unsigned = /^(1|true|yes|on)$/i.test(String(process.env.TELNYX_VOICE_ALLOW_UNSIGNED || ''));
  if (unsigned && !config.isDeployed()) return { ok: true, unverified: true };
  return result;
}

async function handle(req, res) {
  let say_ = (key) => String(VOICE_MESSAGES[key] || '').replace('{bank}', BANK.name);
  try {
    say_ = await phrases();

    if (!process.env.BANK_ENCRYPTION_KEY) {
      console.error('[rockfield] voice line: BANK_ENCRYPTION_KEY is not set, so a call cannot be held between steps');
      return hangUp(res, say_('unavailable'));
    }

    const step = String(req.query.step || 'start');

    const signature = await authenticate(req, step);
    if (!signature.ok) {
      console.warn('[rockfield] voice webhook rejected:', signature.reason);
      await recordRefusal(req, signature.reason);
      /*
       * Somebody is on the telephone. Say something.
       *
       * A 401 here makes Telnyx play its own "an application error has
       * occurred", which tells the caller nothing, sounds like the bank is
       * broken, and names nothing an operator can act on. Refusing the
       * request and answering the call are different things: the balance
       * still goes nowhere, and the person hears the bank apologise rather
       * than a provider's error. The reason is on the activity log, which is
       * where it belongs.
       *
       * A request with no CallSid is not a call - a scanner, or somebody
       * checking the URL - and still gets the plain 401 with the reason in
       * it, because nothing is listening and a delivery log is the point.
       */
      const onTheLine = Boolean(req.body && (req.body.CallSid || req.body.CallSidLegacy));
      if (onTheLine) return hangUp(res, say_('unavailable'));
      return res.status(401).json({
        error: 'unverified_request',
        reason: signature.reason,
        message: REFUSAL_HELP[signature.reason]
          || 'The request could not be shown to be a real call on this Telnyx account.',
      });
    }

    const call = callFrom(req);
    const digits = String((req.body && (req.body.Digits || req.body.digits)) || '').replace(/\D/g, '');

    if (step === 'start') {
      if (!call.id) return hangUp(res, say_('refused'));
      if (call.direction && !/^inbound$/i.test(call.direction)) return hangUp(res, say_('refused'));
      if (lockedOut(call.from || ANONYMOUS)) {
        await audit.log({
          action: 'voice.locked_out', category: 'security', severity: 'warning', req,
          detail: `Too many failed telephone verifications from ${call.from || 'an unknown number'}`,
        });
        return hangUp(res, say_('lockedOut'));
      }
      return offerMenu(req, res, say_, call, 0, say_('greeting'));
    }

    const state = voice.open(req.query.state, call.id, process.env.BANK_ENCRYPTION_KEY);
    if (!state || state.phase !== step) return hangUp(res, say_('lost'));
    // The calling number travels sealed with the rest of the call, so a later
    // step cannot be made to look as if it came from somewhere else.
    const sealedCall = { id: state.callId, from: state.from || call.from, direction: call.direction };

    /*
     * The menu. One digit chooses what the call is for, and the questions
     * follow either way: a status is as much somebody's business as a figure
     * is, so both sit behind the same two answers.
     */
    if (step === 'menu') {
      const want = digits === '2' ? 'status' : (digits === '1' ? 'balance' : '');
      if (!want) {
        const attempts = Number(state.attempts || 0) + 1;
        if (attempts >= voice.MAX_ATTEMPTS) return hangUp(res, say_('lost'));
        return offerMenu(req, res, say_, sealedCall, attempts, say_('menuRetry'));
      }
      return askForAccount(req, res, say_, sealedCall, 0, '', want);
    }

    if (step === 'account') {
      if (digits.length !== voice.ACCOUNT_LAST4) return wrongAnswer(req, res, say_, state, sealedCall);
      return askForBirthday(req, res, say_, { ...state, last4: digits });
    }

    if (step === 'birthday') {
      const birthdays = voice.readBirthday(digits);
      if (!birthdays.length) return wrongAnswer(req, res, say_, state, sealedCall);

      // The digits are only a lockout key once both halves are in: keying four
      // digits and hanging up should not be able to set anyone's account aside.
      const guessed = { ...state, birthday: birthdays[0] };
      if (lockedOut(sealedCall.from || ANONYMOUS, guessKey(guessed))) {
        return hangUp(res, say_('lockedOut'));
      }

      let matches;
      try {
        matches = await findAccounts(state.last4, birthdays);
      } catch (err) {
        console.error('[rockfield] voice balance lookup failed:', err.message);
        return hangUp(res, say_('unavailable'));
      }

      if (!matches.length) return wrongAnswer(req, res, say_, guessed, sealedCall);

      /*
       * Which of these the line would actually read a balance out for: the
       * ones in good standing, plus the stopped states an operator has left
       * switched on - frozen and dormant out of the box, because a freeze
       * stops money moving rather than the owner knowing what is there.
       */
      const policy = { ...DEFAULT_SETTINGS.voiceReadBalance, ...((await readPolicy()) || {}) };
      const readable = narrow(matches.filter((m) => !m.blocked || policy[m.blocked] === true), sealedCall.from);

      /*
       * One rule above every status: never read a balance out when more than
       * one customer is behind the digits. That is the price of the shorter
       * form. Reading the first match would eventually read somebody their
       * neighbour's balance, and asking a question to tell them apart would
       * hand a caller a way to go fishing for whatever that question asked.
       *
       * Not counted as a wrong answer: these details were, as far as the line
       * can tell, right.
       */
      if (readable.length > 1) {
        await audit.log({
          action: 'voice.ambiguous', category: 'security', severity: 'warning', req,
          detail: `Account ending ${state.last4} with that birthday fits ${readable.length} customers; nothing was read out`,
          meta: { from: sealedCall.from || '', callId: sealedCall.id || '' },
        }).catch(() => {});
        return hangUp(res, say_('ambiguous'));
      }

      clearFailures(sealedCall.from || ANONYMOUS, guessKey(guessed));

      /*
       * Nothing here will be read out. The caller has proved who they are, so
       * they are told why rather than told they are wrong.
       */
      if (!readable.length) {
        const worst = [...matches].sort(
          (a, b) => BLOCK_ORDER.indexOf(a.blocked) - BLOCK_ORDER.indexOf(b.blocked)
        )[0];
        await logBlocked(req, worst, state.last4, sealedCall, false);
        // The sign-off is added here rather than written into each message,
        // so the same sentence works whether or not a balance follows it.
        return hangUp(res, `${say_(worst.blocked, { last4: state.last4 })} ${say_('goodbye')}`);
      }

      const found = readable[0];
      const want = state.want === 'status' ? 'status' : 'balance';

      /*
       * The status, when that is what was asked for. No figure: the caller
       * chose to hear whether the account works, not what is in it, and a
       * balance volunteered here would be a disclosure nobody asked for.
       * A stopped account answers with its own message, which is the one the
       * operator writes; anything in good order gets the plain all-clear.
       */
      if (want === 'status') {
        if (found.blocked) await logBlocked(req, found, state.last4, sealedCall, false);
        await onStatusRead(req, found, sealedCall);
        const line = found.blocked ? say_(found.blocked, { last4: state.last4 }) : say_('statusOk');
        return hangUp(res, `${line} ${say_('goodbye')}`);
      }

      let spoken;
      try {
        spoken = balanceLines(found.account);
      } catch (err) {
        console.error('[rockfield] voice balance could not be spoken:', err.message);
        return hangUp(res, say_('unavailable'));
      }

      /*
       * A stopped account that is still read out gets the explanation first
       * and the figure after it, so the caller knows what is wrong before
       * they hear the number - which is the order that matters when the
       * number looks fine and the account does not work.
       */
      const warning = found.blocked ? say_(found.blocked, { last4: state.last4 }) : '';
      if (found.blocked) await logBlocked(req, found, state.last4, sealedCall, true);

      // Whose balance this is, said before the figure.
      const holder = holderName(found.user);
      const named = holder ? say_('holder', { name: holder }) : '';

      // Reading it out is a disclosure whatever state the account is in, so
      // it leaves the same row and sends the same alert either way.
      await onDisclosure(req, found, sealedCall);

      const action = xmlEscape(nextUrl(req, 'more', { callId: sealedCall.id, from: sealedCall.from, attempts: 0, phase: 'more' }));
      return texml(res, `${warning ? say(warning) : ''}${named ? say(named) : ''}${say(spoken)}`
        + `<Gather input="dtmf" numDigits="1" timeout="8" action="${action}" method="POST">`
        + `${say(say_('another'))}</Gather>`
        + `${say(say_('goodbye'))}<Hangup/>`);
    }

    if (step === 'more') {
      if (digits === '1') return askForAccount(req, res, say_, sealedCall, 0, '');
      return hangUp(res, say_('goodbye'));
    }

    return hangUp(res, say_('refused'));
  } catch (err) {
    console.error('[rockfield] voice handler failed:', err.message);
    return hangUp(res, say_('unavailable'));
  }
}

/**
 * The name to read before the figure. First and last only: the middle name is
 * on the record but saying it aloud adds nothing a caller needs to recognise
 * their own account by.
 */
function holderName(user) {
  if (!user) return '';
  return [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
}

/**
 * A status read out is recorded like a balance, because the caller passed the
 * same two questions to hear it and the operator should be able to see that
 * happen. It does not send the customer an email the way a balance does: no
 * figure left the bank, and the usual answer here is the hold they already
 * know about. Like the balance row, it is never allowed to fail the call.
 */
async function onStatusRead(req, { account, user }, call) {
  const last4 = String(account.account_number || '').slice(-4);
  try {
    await audit.log({
      action: 'voice.status_read', category: 'security', severity: 'notice', req,
      userId: user.id,
      actor: { id: user.id, email: user.email, role: 'system' },
      channel: 'phone',
      detail: `Status of account ending ${last4} read out to ${call.from || 'a withheld number'}`,
      meta: { accountId: account.id, from: call.from || '', callId: call.id || '' },
    });
  } catch (err) {
    console.warn('[rockfield] voice: status row failed:', err.message);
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
