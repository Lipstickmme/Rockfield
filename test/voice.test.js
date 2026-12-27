'use strict';

/**
 * The telephone line.
 *
 * Over HTTP against the real app, with a real Ed25519 key pair standing in for
 * Telnyx and the file-backed store standing in for a database - so the line is
 * exercised the way it runs, signature and all.
 *
 * What is worth testing here is the door and the arithmetic: that an unsigned
 * request gets nothing, that a replayed or tampered step gets nothing, that
 * guessing is cut off rather than merely counted, that a balance is spoken as
 * words and not as a number nobody can hear, and that a disclosure leaves a
 * record behind it.
 *
 * Since the line went to eight keys - four of the account number, four of the
 * birthday - the most important case in here is the one where those digits fit
 * more than one customer, and the line has to say nothing at all rather than
 * guess which of them is on the telephone.
 */

const assert = require('assert');
const { VOICE_MESSAGES } = require('../src/bank/constants');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rockfield-voice-'));
process.env.DATA_DIR = DATA_DIR;
process.env.BANK_ENCRYPTION_KEY = 'voice-test-encryption-key';
process.env.BANK_COOKIE_INSECURE = '1';
process.env.PUBLIC_BASE_URL = 'https://bank.test';
process.env.TELNYX_VOICE_RATE_LIMIT = '5000';
delete process.env.RESEND_API_KEY;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.TELNYX_VOICE_ALLOW_UNSIGNED;

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
process.env.TELNYX_PUBLIC_KEY = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');

const { sign } = require(path.join(ROOT, 'src/utils/telnyxSignature'));
const voice = require(path.join(ROOT, 'src/bank/voice'));

let failures = 0;
const ok = (what) => console.log(`  ok  ${what}`);
const check = async (what, fn) => {
  try {
    await fn();
    ok(what);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL  ${what}\n        ${err.message}`);
  }
};

/** A POST shaped the way Telnyx sends one, signed unless told otherwise. */
async function call(base, url, fields, { signed = true, skewSeconds = 0 } = {}) {
  const body = new URLSearchParams(fields).toString();
  const timestamp = Math.floor(Date.now() / 1000) + skewSeconds;
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (signed) {
    headers['telnyx-timestamp'] = String(timestamp);
    headers['telnyx-signature-ed25519'] = sign(privateKey, timestamp, body);
  }
  const target = url.startsWith('http') ? new URL(url) : new URL(url, base);
  const res = await fetch(`${base}${target.pathname}${target.search}`, { method: 'POST', headers, body });
  return { status: res.status, type: res.headers.get('content-type') || '', body: await res.text() };
}

/**
 * Only what the caller actually hears.
 *
 * Assertions about the wording have to run against this and not the whole
 * TeXML: the <Gather> action carries the sealed call state, which is random
 * base64url and will now and then contain a run of digits or a word that an
 * assertion about speech did not mean to match.
 */
const spoken = (texml) => [...texml.matchAll(/<Say[^>]*>([\s\S]*?)<\/Say>/g)]
  .map((m) => m[1])
  .join(' ')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** POST to a TeXML step the way Telnyx does: form-encoded, unsigned. */
async function texml(base, url, fields) {
  const target = url.startsWith('http') ? new URL(url) : new URL(url, base);
  const res = await fetch(`${base}${target.pathname}${target.search}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, type: res.headers.get('content-type') || '', body: await res.text() };
}

/** The action URL out of a <Gather>. */
function actionOf(texml) {
  const match = /action="([^"]+)"/.exec(texml);
  assert.ok(match, `expected a next step in: ${texml.slice(0, 200)}`);
  return match[1].replace(/&amp;/g, '&');
}

/**
 * Press a menu choice and hand back the response that asks for the account
 * digits. Every test that is not about the menu itself goes through this, so
 * the questions they drive are the same ones they always drove.
 */
async function pastMenu(base, res, fields, choice = '1') {
  return texml(base, actionOf(res.body), { ...fields, Digits: choice });
}

(async () => {
  /* ------------------------------------------------------ words, not digits -- */

  await check('a balance is spoken as words, in both directions, to the cent', () => {
    assert.strictEqual(voice.moneyToWords(5240050), 'fifty-two thousand, four hundred dollars and fifty cents');
    assert.strictEqual(voice.moneyToWords(100), 'one dollar and zero cents');
    assert.strictEqual(voice.moneyToWords(-101), 'negative one dollar and one cent');
    assert.strictEqual(voice.moneyToWords(0), 'zero dollars and zero cents');
    assert.strictEqual(voice.digitsToWords('2958'), 'two nine five eight');
  });

  await check('a birthday is read in either order, and nonsense in neither', () => {
    assert.deepStrictEqual(voice.readBirthday('0817'), ['08-17'], 'month first, as the line asks');
    assert.deepStrictEqual(voice.readBirthday('1708'), ['08-17'], 'day first, which half the world keys');
    assert.deepStrictEqual(voice.readBirthday('0304'), ['03-04', '04-03'], 'ambiguous: both, US order first');
    assert.deepStrictEqual(voice.readBirthday('0229'), ['02-29'], 'the leap day is somebody\'s birthday');
    assert.deepStrictEqual(voice.readBirthday('0230'), [], 'the thirtieth of February is not');
    assert.deepStrictEqual(voice.readBirthday('9999'), []);
    assert.deepStrictEqual(voice.readBirthday('081'), [], 'three digits is not a birthday');
    assert.strictEqual(voice.birthdayOf('1984-08-17'), '08-17');
    assert.strictEqual(voice.birthdayOf(''), '');
  });

  await check('a sealed step cannot be read, moved to another call, or edited', () => {
    const sealed = voice.seal({ callId: 'c1', phase: 'birthday', attempts: 0, last4: '3765' }, 'k');
    assert.ok(!sealed.includes('3765'), 'the digits keyed in are not in the URL in clear');
    assert.ok(voice.open(sealed, 'c1', 'k'), 'its own call opens it');
    assert.strictEqual(voice.open(sealed, 'c2', 'k'), null, 'another call does not');
    assert.strictEqual(voice.open(sealed, 'c1', 'other-key'), null, 'another key does not');
    assert.strictEqual(voice.open(`${sealed}AAAA`, 'c1', 'k'), null, 'an edited token does not');
    const stale = voice.seal({ callId: 'c1', phase: 'account', attempts: 0 }, 'k', Date.now() - voice.STATE_TTL_MS - 1000);
    assert.strictEqual(voice.open(stale, 'c1', 'k'), null, 'and nor does an expired one');
  });

  /* ------------------------------------------------------------- over HTTP -- */

  const app = require(path.join(ROOT, 'src/app'));
  const server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Build the bank, then find the demonstration customer's account and birthday.
    await fetch(`${base}/api/health?seed=1`);
    const { db } = require(path.join(ROOT, 'src/bank/db'));
    const customer = (await db.users.find({ role: 'customer' }))[0];
    assert.ok(customer, 'the seed should leave a customer behind');
    await db.users.update(customer.id, { date_of_birth: '1984-08-17' });
    const account = (await db.accounts.find({ user_id: customer.id })).find((a) => a.status === 'active');
    assert.ok(account, 'and an account');

    const last4 = String(account.account_number).slice(-4);
    const birthday = '0817';
    const wrongBirthday = '0101';

    await check('an unverified call hears the questions but is refused before the answer', async () => {
      /*
       * The greeting and the account question disclose nothing, so an
       * unverified call is allowed to hear them - it has to be, because the
       * first instruction request arrives before Telnyx can confirm the call
       * exists. The refusal belongs at the step that would read a balance
       * out, and that is where it is.
       */
      const first = await texml(base, '/api/telnyx/voice', { CallSid: 'c-unver', From: '+2348104942902', Direction: 'inbound' });
      assert.strictEqual(first.status, 200, first.body);
      assert.match(spoken(first.body), /press one for your account balance/i, 'it hears the menu');

      const second = await texml(base, actionOf((await pastMenu(base, first, { CallSid: 'c-unver' })).body), { CallSid: 'c-unver', Digits: last4 });
      assert.strictEqual(second.status, 200, second.body);
      assert.match(spoken(second.body), /birthday|month|day/i, 'and for the birthday');

      const third = await texml(base, actionOf(second.body), { CallSid: 'c-unver', Digits: birthday });
      assert.strictEqual(third.status, 200, third.body);
      assert.match(spoken(third.body), /not available right now/i, 'then the bank stops, in its own words');
      assert.doesNotMatch(spoken(third.body), /dollars|balance/i, 'having said nothing about the money');
    });

    await check('a step with no call on it answers in plain words, not in speech', async () => {
      // Nothing is listening, so the reason belongs in the response where a
      // delivery log can show it.
      const first = await texml(base, '/api/telnyx/voice', { CallSid: 'c-nobody', Direction: 'inbound' });
      const second = await texml(base, actionOf((await pastMenu(base, first, { CallSid: 'c-nobody' })).body), { CallSid: 'c-nobody', Digits: last4 });
      const res = await texml(base, actionOf(second.body), { Digits: birthday });
      assert.strictEqual(res.status, 401, res.body);
      assert.match(res.body, /unverified_request/);
      assert.doesNotMatch(res.body, /<Response>/, 'nothing is spoken to something that cannot hear');
    });

    await check('a signature from outside the time window is refused', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-old', Direction: 'inbound' }, { skewSeconds: -3600 });
      assert.strictEqual(res.status, 200, res.body);
      assert.match(spoken(res.body), /not available right now/i);
      assert.match(res.body, /<Hangup\/>/, 'a replayed signature gets no further than any other refusal');
    });

    await check('an outbound call is not answered', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-out', Direction: 'outbound' });
      assert.match(res.body, /<Hangup\/>/);
      assert.doesNotMatch(res.body, /<Gather/);
    });

    let accountStep;
    await check('an inbound call is answered in TeXML, offers the menu, then asks for the account', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-1', From: '+16145550101', Direction: 'inbound' });
      assert.strictEqual(res.status, 200);
      assert.match(res.type, /text\/xml/);
      assert.match(res.body, /<Gather input="dtmf" numDigits="1"/, 'the menu takes one key');
      assert.match(spoken(res.body), /press one for your account balance/i);
      assert.match(spoken(res.body), /press two for your account status/i);
      assert.match(res.body, /Rockfield/, 'the bank names itself, from settings');
      /*
       * The next step goes back to the host the call arrived on, which is
       * not the configured base URL - PUBLIC_BASE_URL is https://bank.test
       * in this suite and the request came in on the loopback address. A
       * webhook's callback belongs on whatever host the provider reached,
       * because that is the one demonstrably working.
       */
      const action = actionOf(res.body);
      assert.ok(action.startsWith(`${base}/api/telnyx/voice`),
        `the next step follows the host the call arrived on, got ${action}`);
      assert.ok(!action.startsWith('https://bank.test'),
        'and not the configured base URL, which may be a different host entirely');
      // Choosing a balance leads to the same two questions it always did.
      const chosen = await call(base, actionOf(res.body), { CallSid: 'c-1', Digits: '1' });
      assert.match(chosen.body, /<Gather input="dtmf" numDigits="4"/);
      assert.match(spoken(chosen.body), /last four digits of your account number/i);
      accountStep = actionOf(chosen.body);
    });

    let birthdayStep;
    await check('the four digits are taken and the birthday asked for, without the year', async () => {
      const res = await call(base, accountStep, { CallSid: 'c-1', Digits: last4 });
      assert.match(res.body, /numDigits="4"/);
      assert.match(res.body, /two for the month and two for the day/);
      assert.doesNotMatch(res.body, /year/i, 'the year is not asked for');
      birthdayStep = actionOf(res.body);
    });

    await check('the balance is read out, with the account it belongs to', async () => {
      const res = await call(base, birthdayStep, { CallSid: 'c-1', Digits: birthday });
      assert.match(res.body, new RegExp(voice.moneyToWords(account.balance).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(res.body, new RegExp(voice.digitsToWords(last4)),
        'and says which account, by its last four');
      assert.doesNotMatch(spoken(res.body), /\d{4,}/, 'nothing is spoken as a bare number');
      /*
       * The account holder is now named before the figure, at the bank's
       * request. It is a disclosure, and a deliberate one: the caller has
       * already keyed four digits of the account number and a birthday that
       * matched exactly one customer, and the name is what tells them the
       * figure is theirs. Nothing is said before those two answers.
       */
      assert.match(spoken(res.body), new RegExp(`account holder: ${customer.first_name} ${customer.last_name}`, 'i'),
        'the account holder is named before the figure');
      assert.ok(spoken(res.body).indexOf(customer.last_name) < spoken(res.body).indexOf('balance'),
        'and named before it, not after');
      assert.match(res.body, /For another account, press one/);
    });

    await check('the disclosure is on the activity log and alerted to the customer', async () => {
      const rows = await db.activity.find({ action: 'voice.balance_read' });
      assert.strictEqual(rows.length, 1, 'exactly one row for one balance read out');
      assert.strictEqual(rows[0].user_id, customer.id);
      assert.strictEqual(rows[0].channel, 'phone');
      assert.match(rows[0].detail, new RegExp(String(account.account_number).slice(-4)));
      const sent = await db.alerts.find({ user_id: customer.id, type: 'phone_balance' });
      assert.strictEqual(sent.length, 1, 'and the customer is told it happened');
    });

    await check('a tampered step reaches no account and ends the call', async () => {
      const before = (await db.activity.find({ action: 'voice.balance_read' })).length;
      const url = new URL(birthdayStep);
      url.searchParams.set('state', `${url.searchParams.get('state')}AAAA`);
      const res = await call(base, url.toString(), { CallSid: 'c-1', Digits: birthday });
      assert.match(res.body, /could not follow that/i);
      assert.strictEqual((await db.activity.find({ action: 'voice.balance_read' })).length, before,
        'and nothing was read out');
    });

    await check('a step replayed under a different call id is refused', async () => {
      const res = await call(base, birthdayStep, { CallSid: 'someone-elses-call', Digits: birthday });
      assert.match(res.body, /could not follow that/i);
    });

    await check('digits that fit two customers read out nothing at all', async () => {
      /*
       * The case the short form creates and the one that matters most: build a
       * second customer whose account ends the same way and who was born on
       * the same day of the year, and check the line stops rather than picking
       * one of them.
       */
      const usersLib = require(path.join(ROOT, 'src/bank/users'));
      const accountsLib = require(path.join(ROOT, 'src/bank/accounts'));
      const { user: twin } = await usersLib.createUser({
        email: 'twin@example.test', firstName: 'Twin', lastName: 'Case',
        password: 'Rockfield#Twin2026', dateOfBirth: '1991-08-17', role: 'customer',
      });
      const twinAccount = await accountsLib.openAccount(twin, {
        productId: 'premier_checking', type: 'checking', openingBalance: 123400,
      });
      // Same last four as the account under test: that is the collision.
      await db.accounts.update(twinAccount.id, {
        account_number: `${String(twinAccount.account_number).slice(0, -4)}${last4}`,
      });

      const before = (await db.activity.find({ action: 'voice.balance_read' })).length;
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-8', From: '+16145550801', Direction: 'inbound' });
      const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: 'c-8', From: '+16145550801' })).body), { CallSid: 'c-8', From: '+16145550801', Digits: last4 });
      const answered = await call(base, actionOf(entered.body), { CallSid: 'c-8', From: '+16145550801', Digits: birthday });

      assert.match(answered.body, /match more than one account/i, 'it says why, so a real customer knows to go elsewhere');
      assert.doesNotMatch(answered.body, /dollars/, 'and reads out no balance');
      assert.doesNotMatch(answered.body, /<Gather/, 'and does not invite another guess');
      assert.strictEqual((await db.activity.find({ action: 'voice.balance_read' })).length, before,
        'nothing was disclosed');
      const flagged = await db.activity.find({ action: 'voice.ambiguous' });
      assert.strictEqual(flagged.length, 1, 'but it is on the record, because it needs fixing by hand');

      await check('unless the caller rings from a number on one of their records', async () => {
        // Caller ID is not a credential and cannot let anyone past the digits
        // above; it only picks between customers who already matched.
        await db.users.update(twin.id, { mobile: '+16145550801' });
        const start2 = await call(base, '/api/telnyx/voice', { CallSid: 'c-9', From: '+16145550801', Direction: 'inbound' });
        const entered2 = await call(base, actionOf((await pastMenu(base, start2, { CallSid: 'c-9', From: '+16145550801' })).body), { CallSid: 'c-9', From: '+16145550801', Digits: last4 });
        const answered2 = await call(base, actionOf(entered2.body), { CallSid: 'c-9', From: '+16145550801', Digits: birthday });
        assert.match(answered2.body, new RegExp(voice.moneyToWords(123400).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
          'the balance read out is the one belonging to that telephone');
      });

      await check('a frozen twin counts towards the collision, because it would be read out too', async () => {
        /*
         * The collision rule has to be about what the line would say, not
         * about which accounts are in good standing. A frozen account reads
         * its balance out, so a frozen twin is every bit as much a wrong
         * person to read out as an active one.
         */
        await db.users.update(twin.id, { mobile: '' });   // no tiebreak this time
        await db.accounts.update(twinAccount.id, { status: 'frozen' });
        const before = (await db.activity.find({ action: 'voice.balance_read' })).length;
        const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-10', From: '+16145550902', Direction: 'inbound' });
        const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: 'c-10', From: '+16145550902' })).body), { CallSid: 'c-10', From: '+16145550902', Digits: last4 });
        const said = (await call(base, actionOf(entered.body), { CallSid: 'c-10', From: '+16145550902', Digits: birthday })).body;
        assert.match(spoken(said), /match more than one account/i);
        assert.doesNotMatch(spoken(said), /dollars/);
        assert.strictEqual((await db.activity.find({ action: 'voice.balance_read' })).length, before);

        // Closed does not read out, so a closed twin is not a collision: the
        // live account answers and the closed one is simply not in the way.
        await db.accounts.update(twinAccount.id, { status: 'closed' });
        const start2 = await call(base, '/api/telnyx/voice', { CallSid: 'c-11', From: '+16145550903', Direction: 'inbound' });
        const entered2 = await call(base, actionOf((await pastMenu(base, start2, { CallSid: 'c-11', From: '+16145550903' })).body), { CallSid: 'c-11', From: '+16145550903', Digits: last4 });
        const said2 = (await call(base, actionOf(entered2.body), { CallSid: 'c-11', From: '+16145550903', Digits: birthday })).body;
        assert.match(spoken(said2), /dollars/, 'the live account still answers');
      });

      await db.accounts.update(twinAccount.id, { status: 'closed' });
      await db.users.update(twin.id, { status: 'closed' });
    });

    /**
     * One whole call of wrong answers, from "hello" to the hang-up.
     *
     * Against digits of its own by default, because guessing sets the keyed
     * digits aside as well as the caller, and the tests after this still need
     * the real account to answer.
     */
    async function callAndGuessWrong(callId, from, tryAccount = '9001') {
      let said = await call(base, '/api/telnyx/voice', { CallSid: callId, From: from, Direction: 'inbound' });
      for (let attempt = 0; attempt < voice.MAX_ATTEMPTS; attempt += 1) {
        if (!/<Gather/.test(said.body)) break;
        const entered = await call(base, actionOf((await pastMenu(base, said, { CallSid: callId, From: from })).body), { CallSid: callId, From: from, Digits: tryAccount });
        said = await call(base, actionOf(entered.body), { CallSid: callId, From: from, Digits: wrongBirthday });
      }
      return said.body;
    }

    await check('three wrong answers end the call, saying no more than that', async () => {
      const said = await callAndGuessWrong('c-2', '+16145550909');
      assert.match(said, /<Hangup\/>/, 'the third wrong answer ends the call');
      assert.doesNotMatch(said, /<Gather/, 'with no fourth try');
      assert.doesNotMatch(said, /dollars/, 'and no balance');
      // Saying which half was wrong would make the line a way of testing
      // account numbers on their own.
      assert.doesNotMatch(said, /account number|date of birth/i);
    });

    await check('a run of wrong answers sets the calling number aside', async () => {
      const from = '+16145550909';
      await callAndGuessWrong('c-2b', from);  // a second call takes it past the limit
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-3', From: from, Direction: 'inbound' });
      assert.match(res.body, /set aside for your security/i, 'ringing back does not reset the count');
      assert.match(res.body, /<Hangup\/>/);
      assert.doesNotMatch(res.body, /<Gather/, 'and it is not even asked for again');
      const locked = await db.activity.find({ action: 'voice.locked_out' });
      assert.ok(locked.length >= 1, 'and the lockout is on the record');
    });

    await check('a caller who has not been guessing is unaffected', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-3b', From: '+16145550303', Direction: 'inbound' });
      assert.match(res.body, /<Gather/, 'one number being set aside does not close the line');
    });

    await check('a real TeXML call, which carries no signature, is answered', async () => {
      /*
       * The shape Telnyx actually sends: form-encoded, POST, no signature
       * header of any kind. The bank proves the call by asking Telnyx
       * whether the CallSid exists, which is what Telnyx documents in place
       * of signing. A stand-in for their API stands here, because
       * api.telnyx.com is not reachable from the test environment.
       */
      const seen = [];
      const real = 'v3:JEUM8o7gMEMORkRbhnI9jUdy4O5LQXs7PiSEtT4Ce59ARa9UnDGetQ';
      const telnyxApi = http.createServer((rq, rs) => {
        seen.push({ url: rq.url, auth: rq.headers.authorization });
        rs.writeHead(rq.url.endsWith(encodeURIComponent(real)) ? 200 : 404,
          { 'Content-Type': 'application/json' });
        rs.end('{}');
      }).listen(0, '127.0.0.1');
      await new Promise((r) => telnyxApi.once('listening', r));

      const kept = {
        key: process.env.TELNYX_API_KEY,
        account: process.env.TELNYX_ACCOUNT_SID,
        url: process.env.TELNYX_TEXML_API_URL,
      };
      process.env.TELNYX_API_KEY = 'KEY123';
      process.env.TELNYX_ACCOUNT_SID = '8303f7ba-6e84-408b-8dff-4de745e6bd33';
      process.env.TELNYX_TEXML_API_URL = `http://127.0.0.1:${telnyxApi.address().port}/v2/texml`;

      const texmlPost = (fields) => fetch(`${base}/api/telnyx/voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });

      try {
        const good = {
          AccountSid: '8303f7ba-6e84-408b-8dff-4de745e6bd33',
          CallSid: real,
          CallSidLegacy: real,
          CallStatus: 'in-progress',
          CallerId: '+2348104942902',
          From: '+2348104942902',
          To: '+19457869177',
          Direction: 'inbound',
          CallingPartyType: 'pstn',
        };

        const res = await texmlPost(good);
        assert.strictEqual(res.status, 200, 'an unsigned TeXML call is answered');
        const body = await res.text();
        assert.match(res.headers.get('content-type') || '', /text\/xml/);
        assert.match(body, /<Gather input="dtmf" numDigits="1"/, 'the menu comes first');
        assert.match(spoken(body), /press one for your account balance/i);

        // Choose a balance; the questions follow.
        const menu = await texml(base, actionOf(body),
          { AccountSid: good.AccountSid, CallSid: real, Digits: '1' });
        assert.strictEqual(menu.status, 200, 'the menu key is taken');
        assert.match(spoken(menu.body), /last four digits of your account number/i);

        /*
         * Nothing was asked of Telnyx yet, and that is the point. Fetch a
         * call is documented as eventually consistent and this request
         * arrives as the call begins, so asking here 404s on a real call.
         */
        assert.strictEqual(seen.length, 0, 'the greeting waits on nothing');

        const step2 = await texml(base, actionOf(menu.body),
          { AccountSid: good.AccountSid, CallSid: real, Digits: last4 });
        assert.strictEqual(step2.status, 200, 'the keypress is taken');
        assert.match(spoken(step2.body), /birthday|month|day/i);
        assert.strictEqual(seen.length, 0, 'and still nothing is asked');

        // The birthday step would read a balance out, so here it is asked.
        const step3 = await texml(base, actionOf(step2.body),
          { AccountSid: good.AccountSid, CallSid: real, Digits: birthday });
        assert.strictEqual(step3.status, 200, 'the balance step is answered');
        assert.match(spoken(step3.body), /dollars/i, 'and the balance is read');

        assert.strictEqual(seen.length, 1, 'the call was confirmed with Telnyx, once');
        assert.ok(seen[0].url.includes('/Accounts/8303f7ba-6e84-408b-8dff-4de745e6bd33/Calls/'),
          `asked about the call on the account, got ${seen[0].url}`);
        assert.strictEqual(seen[0].auth, 'Bearer KEY123', 'with the API key');

        // An invented call gets the questions and then nothing, which is the
        // whole protection: it is stopped before the answer, not before the
        // greeting.
        const b1 = await texmlPost({ ...good, CallSid: 'v3:invented', CallSidLegacy: 'v3:invented' });
        const b1body = await b1.text();
        const b1menu = await texml(base, actionOf(b1body), { CallSid: 'v3:invented', Digits: '1' });
        const b2 = await texml(base, actionOf(b1menu.body), { CallSid: 'v3:invented', Digits: last4 });
        const b3 = await texml(base, actionOf(b2.body), { CallSid: 'v3:invented', Digits: birthday });
        assert.strictEqual(b3.status, 200, 'a CallSid Telnyx does not know is answered, not errored');
        assert.match(spoken(b3.body), /not available right now/i);
        assert.doesNotMatch(spoken(b3.body), /dollars/i, 'and hears no balance');

        const wrong = await texmlPost({ ...good, AccountSid: 'somebody-else' });
        assert.strictEqual(wrong.status, 200, 'another account is answered too');
        assert.match(spoken(await wrong.text()), /not available right now/i,
          'but turned away at once, because the account is known to be wrong');

        // A later step naming the wrong account is refused too, seal or no seal.
        const wrongLater = await texml(base, actionOf(body),
          { AccountSid: 'somebody-else', CallSid: real, Digits: last4 });
        assert.strictEqual(wrongLater.status, 200, 'a continuation on another account is answered');
        assert.match(spoken(wrongLater.body), /not available right now/i,
          'and gets no further than the first step would have');
      } finally {
        process.env.TELNYX_API_KEY = kept.key || '';
        process.env.TELNYX_ACCOUNT_SID = kept.account || '';
        if (kept.url) process.env.TELNYX_TEXML_API_URL = kept.url;
        else delete process.env.TELNYX_TEXML_API_URL;
        if (!kept.key) delete process.env.TELNYX_API_KEY;
        if (!kept.account) delete process.env.TELNYX_ACCOUNT_SID;
        telnyxApi.close();
      }
    });

    await check('a refused call leaves a note saying why', async () => {
      /*
       * The whole point: a refused webhook is invisible from every side at
       * once. This puts the reason where the successful calls already are.
       */
      /*
       * The earlier unsigned-request test already produced one, and the
       * throttle below means this minute gets no more - so the row to read
       * is that one, which is the right thing to be asserting anyway.
       */
      const rows = await db.activity.find({ action: 'voice.refused' });
      assert.ok(rows.length >= 1, 'an unsigned call left a note');
      // By reason, not by position: rows are kept per reason now, so the
      // most recent one is whichever check last turned somebody away.
      const row = rows.filter((r) => r.meta && r.meta.reason === 'call_verification_not_configured').pop();
      assert.ok(row, 'including the call that found the line unconfigured');
      assert.strictEqual(row.meta.reason, 'call_verification_not_configured',
        'and says which check turned it away');
      assert.strictEqual(row.meta.signatureHeader, false, 'noting TeXML sent no signature, as it never does');
      assert.ok(row.meta.bodyBytes > 0, 'while the body did arrive, so the host is not the problem');
      assert.ok(typeof row.meta.reachedOn === 'string', 'and which host it came in on');
      // Nothing of the call itself, and nothing about the key.
      const text = JSON.stringify(row);
      assert.doesNotMatch(text, /[A-Za-z0-9+/]{40,}/, 'no key material or sealed state');

      /*
       * Throttled, so a stranger cannot bury the log in these. Asserted as
       * "two together never both write" rather than against the window
       * itself: the window is a minute, which is longer than this suite
       * takes, so testing it by elapsed time would pass or fail on timing.
       */
      const start = (await db.activity.find({ action: 'voice.refused' })).length;
      // Same reason twice: the second writes nothing.
      for (const id of ['c-ref2', 'c-ref3']) {
        await fetch(`${base}/api/telnyx/voice`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ CallSid: id, From: '+2348104942902' }).toString(),
        });
      }
      const after = (await db.activity.find({ action: 'voice.refused' })).length;
      assert.ok(after - start <= 1, `two refusals together wrote ${after - start} rows, expected at most one`);
    });

    await check('the callback follows the host Telnyx used, www or apex', async () => {
      /*
       * The case this exists for: the TeXML application posts to www, the
       * configured base URL is the apex. The greeting plays, the caller
       * presses a key, and the next POST goes to a host the provider was
       * never pointed at. Nothing in the call says so.
       */
      for (const host of ['www.rockfieldglobalfinance.com', 'rockfieldglobalfinance.com']) {
        const body = new URLSearchParams({ CallSid: `c-host-${host}`, From: '+16145550101' }).toString();
        const timestamp = Math.floor(Date.now() / 1000);
        const res = await fetch(`${base}/api/telnyx/voice`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-Forwarded-Host': host,
            'X-Forwarded-Proto': 'https',
            'telnyx-timestamp': String(timestamp),
            'telnyx-signature-ed25519': sign(privateKey, timestamp, body),
          },
          body,
        });
        const action = actionOf(await res.text());
        assert.ok(action.startsWith(`https://${host}/api/telnyx/voice`),
          `a call reaching ${host} must come back to ${host}, got ${action}`);
      }
    });

    await check('a body eaten before we see it is named, not blamed on the key', async () => {
      /*
       * The production-only failure. A platform that parses the body itself
       * leaves the stream spent, so there are no bytes to check the
       * signature against - and verify() compares against an empty buffer
       * and says signature_mismatch, which reads as "wrong key". Acting on
       * that means tearing out a key that was right.
       */
      const { handle } = require(path.join(ROOT, 'src/controllers/voiceController'));
      const req = {
        headers: { 'telnyx-signature-ed25519': 'x', 'telnyx-timestamp': String(Math.floor(Date.now() / 1000)) },
        query: {}, body: { CallSid: 'c-pp', From: '+15550001111' },
        rawBody: Buffer.alloc(0), rawBodyMissing: 'consumed_by_platform',
      };
      let status = 0; let payload = null; let spokenXml = '';
      await handle(req, {
        status(code) { status = code; return this; },
        json(obj) { payload = obj; return this; },
        set() { return this; }, type() { return this; },
        send(xml) { spokenXml = String(xml); return this; },
      });
      // There is a CallSid on it, so somebody is on the telephone and hears
      // the bank. The finding itself goes where a finding belongs.
      assert.strictEqual(status, 200, 'the caller is answered');
      assert.strictEqual(payload, null, 'nothing is returned as JSON to a telephone');
      assert.match(spoken(spokenXml), /not available right now/i);

      const rows = await db.activity.find({ action: 'voice.refused' });
      const named = rows.some((r) => r.meta && r.meta.reason === 'raw_body_unavailable');
      assert.ok(named, 'and the log names the spent body, rather than blaming the key');
    });

    await check('the webhook URL answers a browser, so it can be checked', async () => {
      /*
       * Pasting the webhook URL into a browser is the first thing anybody
       * does when a call does not work. It used to answer "Cannot GET".
       */
      const res = await fetch(`${base}/api/telnyx/voice`, { headers: { Host: 'www.example.test' } });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.endpoint, 'rockfield-voice-webhook');
      assert.ok(body.reachedOn, 'it says which host it was reached on, which is how a redirect is spotted');
      assert.strictEqual(typeof body.apiKeySet, 'boolean');
      assert.strictEqual(typeof body.accountSidSet, 'boolean');
      assert.match(body.callVerification, /^(on|not configured)$/,
        'and whether the line can verify a call at all, which is what closes it');
      assert.match(body.expects, /not signed/i,
        'saying plainly that TeXML is unsigned, so nobody hunts a key again');
      // It must stay a status page and never an oracle.
      const text = JSON.stringify(body);
      assert.doesNotMatch(text, /[A-Za-z0-9+/]{40,}/, 'no key material, however encoded');
      assert.doesNotMatch(text, /balance|account_number|dollars/i, 'nothing about anybody money');
    });

    await check('a stopped account is told why, rather than told it is wrong', async () => {
      /*
       * The behaviour this replaced: any account the bank had halted was
       * treated as digits that matched nothing, so a customer whose account
       * was frozen keyed in the right details and was told they were wrong,
       * and went off hunting for a mistake that was not theirs.
       *
       * It is said only once both halves of the right answer are in, which is
       * the same bar the balance sits behind, so it gives nothing away that
       * reading the balance would not have.
       */
      const ask = async (id) => {
        const start = await call(base, '/api/telnyx/voice', { CallSid: id, From: '+16145550202', Direction: 'inbound' });
        const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: id, From: '+16145550202' })).body), { CallSid: id, From: '+16145550202', Digits: last4 });
        return (await call(base, actionOf(entered.body), { CallSid: id, From: '+16145550202', Digits: birthday })).body;
      };

      // Off by default: the message, the sign-off, and no figure.
      for (const state of ['restricted', 'closed']) {
        await db.accounts.update(account.id, { status: state });
        const said = spoken(await ask(`c-s-${state}`));
        /*
         * Against the shipped message for that state rather than a phrase
         * copied out of it: the wording is the operator's to change, and an
         * assertion that quotes it fails the next time they do.
         */
        assert.ok(said.includes(VOICE_MESSAGES[state]),
          `an account marked ${state} is told what is wrong, in the words set for it`);
        assert.doesNotMatch(said, /dollars/, `and no balance is read out for a ${state} account`);
        assert.doesNotMatch(said, /did not match/i, 'and it is not called a wrong answer');
        assert.match(said, /Goodbye/, 'the call still signs off properly');
      }

      // On by default: the warning first, then the figure, then the usual end.
      for (const state of ['frozen', 'dormant']) {
        await db.accounts.update(account.id, { status: state });
        const body = await ask(`c-s-${state}`);
        const said = spoken(body);
        assert.match(said, new RegExp(state, 'i'), `a ${state} account is told so`);
        assert.match(said, new RegExp(voice.moneyToWords(account.balance).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
          `and still hears the balance, because a ${state} account's money is intact`);
        assert.ok(said.indexOf(state) < said.indexOf('has a balance'),
          'the warning comes before the number, which is the order that matters');
        assert.match(body, /<Gather/, 'and another account can still be asked for');
      }
      await db.accounts.update(account.id, { status: 'active' });

      // The customer's own state outranks the account's: somebody whose whole
      // relationship is suspended should hear that, not that one account of
      // theirs is dormant - and a suspension reads out no balance.
      await db.accounts.update(account.id, { status: 'dormant' });
      await db.users.update(customer.id, { status: 'suspended' });
      const said = spoken(await ask('c-s-user'));
      assert.match(said, /hold on this account/i, 'the customer being suspended is what is said');
      assert.doesNotMatch(said, /dormant/i);
      assert.doesNotMatch(said, /dollars/, 'and nothing is read out while a customer is suspended');
      await db.users.update(customer.id, { status: 'active' });
      await db.accounts.update(account.id, { status: 'active' });

      const logged = await db.activity.find({ action: 'voice.blocked' });
      assert.strictEqual(logged.length, 5, 'each one is on the record, read out or not');
      assert.strictEqual(logged[0].channel, 'phone');
      assert.ok(logged.some((r) => /the balance was read out/.test(r.detail)), 'and the row says which it was');
      assert.ok(logged.some((r) => /no balance was read out/.test(r.detail)));
    });

    await check('reading a stopped account out is a disclosure like any other', async () => {
      const before = (await db.activity.find({ action: 'voice.balance_read' })).length;
      const alertsBefore = (await db.alerts.find({ user_id: customer.id, type: 'phone_balance' })).length;
      await db.accounts.update(account.id, { status: 'frozen' });
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-d1', From: '+16145550606', Direction: 'inbound' });
      const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: 'c-d1', From: '+16145550606' })).body), { CallSid: 'c-d1', From: '+16145550606', Digits: last4 });
      await call(base, actionOf(entered.body), { CallSid: 'c-d1', From: '+16145550606', Digits: birthday });
      await db.accounts.update(account.id, { status: 'active' });
      assert.strictEqual((await db.activity.find({ action: 'voice.balance_read' })).length, before + 1,
        'the activity row is written whatever state the account is in');
      assert.strictEqual((await db.alerts.find({ user_id: customer.id, type: 'phone_balance' })).length, alertsBefore + 1,
        'and the customer is told it happened');
    });

    await check('an operator can switch a state on or off, and the line follows', async () => {
      const settingsLib = require(path.join(ROOT, 'src/bank/settings'));
      const ask = async (id) => {
        const start = await call(base, '/api/telnyx/voice', { CallSid: id, From: '+16145550707', Direction: 'inbound' });
        const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: id, From: '+16145550707' })).body), { CallSid: id, From: '+16145550707', Digits: last4 });
        return spoken((await call(base, actionOf(entered.body), { CallSid: id, From: '+16145550707', Digits: birthday })).body);
      };
      try {
        await db.accounts.update(account.id, { status: 'restricted' });
        await settingsLib.save({ voiceReadBalance: { restricted: true } });
        assert.match(await ask('c-sw1'), /dollars/, 'switched on, restricted now reads out');

        await db.accounts.update(account.id, { status: 'frozen' });
        await settingsLib.save({ voiceReadBalance: { frozen: false } });
        const quiet = await ask('c-sw2');
        assert.doesNotMatch(quiet, /dollars/, 'switched off, frozen no longer reads out');
        assert.match(quiet, /frozen/i, 'but still says what is wrong');
        assert.match(quiet, /Goodbye/, 'and still signs off');
      } finally {
        await settingsLib.save({ voiceReadBalance: { restricted: false, frozen: true } });
        await db.accounts.update(account.id, { status: 'active' });
      }
    });

    await check('an operator can change what the line says, without a deploy', async () => {
      const settingsLib = require(path.join(ROOT, 'src/bank/settings'));
      await settingsLib.save({
        voice: {
          greeting: 'Thank you for calling {bank}, open all hours.',
          frozen: 'The account ending {last4} is on hold. Ring {email} about it. Goodbye.',
        },
      });
      try {
        const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-w1', From: '+16145550404', Direction: 'inbound' });
        assert.match(start.body, /open all hours/, 'the new greeting is spoken');
        assert.match(start.body, /Rockfield/, 'and {bank} is still filled in');

        await db.accounts.update(account.id, { status: 'frozen' });
        const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: 'c-w1', From: '+16145550404' })).body), { CallSid: 'c-w1', From: '+16145550404', Digits: last4 });
        const said = (await call(base, actionOf(entered.body), { CallSid: 'c-w1', From: '+16145550404', Digits: birthday })).body;
        assert.match(said, new RegExp(`ending ${last4}`), '{last4} is filled in with what the caller keyed');
        assert.match(said, /@/, 'and {email} with the support address');
        await db.accounts.update(account.id, { status: 'active' });
      } finally {
        // Blank restores the built-in wording rather than silencing the line.
        await settingsLib.save({ voice: { greeting: '', frozen: '' } });
      }
      const back = await call(base, '/api/telnyx/voice', { CallSid: 'c-w2', From: '+16145550405', Direction: 'inbound' });
      assert.match(back.body, /Welcome to/, 'clearing a message puts the default back');
    });

    await check('pressing two reads the status and no figure at all', async () => {
      /*
       * The second choice answers the other question a caller rings with:
       * whether the account works. It goes through the same two answers as
       * the balance does - a hold is as much somebody's business as a figure
       * - and then says nothing about the money, because nobody asked.
       */
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-st', From: '+16145550777', Direction: 'inbound' });
      const chosen = await call(base, actionOf(start.body), { CallSid: 'c-st', From: '+16145550777', Digits: '2' });
      assert.match(spoken(chosen.body), /last four digits/i, 'the questions still come first');
      const entered = await call(base, actionOf(chosen.body), { CallSid: 'c-st', From: '+16145550777', Digits: last4 });
      const said = await call(base, actionOf(entered.body), { CallSid: 'c-st', From: '+16145550777', Digits: birthday });

      assert.strictEqual(said.status, 200, said.body);
      assert.match(spoken(said.body), /open and in good order/i, 'the status is read');
      assert.doesNotMatch(spoken(said.body), /dollars|cents|balance/i, 'and not a penny of it');
      assert.match(spoken(said.body), /thank you for calling/i, 'with the sign-off');

      // It is a disclosure of a kind, so the operator can see it happened.
      const rows = (await db.activity.find({ action: 'voice.status_read' })) || [];
      assert.ok(rows.length >= 1, 'the status read leaves a row');
    });

    await check('a key that is on no menu is asked again, then the call ends', async () => {
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-m9', From: '+16145550778', Direction: 'inbound' });
      let res = await call(base, actionOf(start.body), { CallSid: 'c-m9', From: '+16145550778', Digits: '9' });
      assert.match(spoken(res.body), /press one for your account balance/i, 'the menu is offered again');
      assert.doesNotMatch(spoken(res.body), /last four digits/i, 'and no question is asked yet');

      // Keep pressing nothing useful and the line gives up rather than loop.
      for (let i = 0; i < voice.MAX_ATTEMPTS; i += 1) {
        const next = actionOf(res.body);
        res = await call(base, next, { CallSid: 'c-m9', From: '+16145550778', Digits: '9' });
        if (!/<Gather/.test(res.body)) break;
      }
      assert.doesNotMatch(res.body, /<Gather/, 'the call ends instead of asking for ever');
      assert.match(res.body, /<Hangup\/>/);
    });

    await check('digits guessed at from several numbers are set aside themselves', async () => {
      const target = last4;
      await callAndGuessWrong('c-5', '+16145550501', target);
      await callAndGuessWrong('c-6', '+16145550502', target);
      // A third number, which has never guessed at anything: the account is
      // what is set aside now, not the caller.
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-7', From: '+16145550503', Direction: 'inbound' });
      assert.match(start.body, /<Gather/, 'the caller is let in');
      const entered = await call(base, actionOf((await pastMenu(base, start, { CallSid: 'c-7', From: '+16145550503' })).body),
        { CallSid: 'c-7', From: '+16145550503', Digits: target });
      const answered = await call(base, actionOf(entered.body), { CallSid: 'c-7', From: '+16145550503', Digits: birthday });
      assert.match(answered.body, /set aside for your security/i, 'but the right answer is no longer taken');
      assert.doesNotMatch(answered.body, /dollars/);
    });
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  if (failures) {
    console.error(`\n${failures} voice test(s) failed`);
    process.exit(1);
  }
  console.log('\n  telephone line tests passed');
  process.exit(0);
})().catch((err) => {
  console.error('\nFAILED:', err);
  process.exit(1);
});
