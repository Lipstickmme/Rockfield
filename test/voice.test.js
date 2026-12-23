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

/** The action URL out of a <Gather>. */
function actionOf(texml) {
  const match = /action="([^"]+)"/.exec(texml);
  assert.ok(match, `expected a next step in: ${texml.slice(0, 200)}`);
  return match[1].replace(/&amp;/g, '&');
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

    await check('an unsigned request is refused, and reaches no account', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-unsigned', Direction: 'inbound' }, { signed: false });
      assert.strictEqual(res.status, 401, res.body);
      assert.match(res.body, /invalid_signature/);
      assert.doesNotMatch(res.body, /<Response>/, 'nothing is said to a caller who is not one');
    });

    await check('a signature from outside the time window is refused', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-old', Direction: 'inbound' }, { skewSeconds: -3600 });
      assert.strictEqual(res.status, 401, res.body);
      assert.match(res.body, /timestamp_out_of_tolerance/);
    });

    await check('an outbound call is not answered', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-out', Direction: 'outbound' });
      assert.match(res.body, /<Hangup\/>/);
      assert.doesNotMatch(res.body, /<Gather/);
    });

    let accountStep;
    await check('an inbound call is answered in TeXML and asks for the account number', async () => {
      const res = await call(base, '/api/telnyx/voice', { CallSid: 'c-1', From: '+16145550101', Direction: 'inbound' });
      assert.strictEqual(res.status, 200);
      assert.match(res.type, /text\/xml/);
      assert.match(res.body, /<Gather input="dtmf" numDigits="4"/);
      assert.match(res.body, /last four digits of your account number/i);
      assert.match(res.body, /Rockfield/, 'the bank names itself, from settings');
      assert.ok(actionOf(res.body).startsWith('https://bank.test/api/telnyx/voice'),
        'the next step is on the configured base URL, not a hard-coded host');
      accountStep = actionOf(res.body);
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
      assert.doesNotMatch(res.body, /\d{4,}/, 'nothing is spoken as a bare number');
      assert.doesNotMatch(res.body, new RegExp(customer.last_name || 'zzzz', 'i'), 'the customer is never named aloud');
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
      const entered = await call(base, actionOf(start.body), { CallSid: 'c-8', From: '+16145550801', Digits: last4 });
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
        const entered2 = await call(base, actionOf(start2.body), { CallSid: 'c-9', From: '+16145550801', Digits: last4 });
        const answered2 = await call(base, actionOf(entered2.body), { CallSid: 'c-9', From: '+16145550801', Digits: birthday });
        assert.match(answered2.body, new RegExp(voice.moneyToWords(123400).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
          'the balance read out is the one belonging to that telephone');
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
        const entered = await call(base, actionOf(said.body), { CallSid: callId, From: from, Digits: tryAccount });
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

    await check('a closed account is the same answer as a wrong number', async () => {
      await db.accounts.update(account.id, { status: 'closed' });
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-4', From: '+16145550202', Direction: 'inbound' });
      const entered = await call(base, actionOf(start.body), { CallSid: 'c-4', Digits: last4 });
      const answered = await call(base, actionOf(entered.body), { CallSid: 'c-4', Digits: birthday });
      assert.doesNotMatch(answered.body, /dollars/);
      assert.match(answered.body, /did not match/i);
      await db.accounts.update(account.id, { status: 'active' });
    });

    await check('digits guessed at from several numbers are set aside themselves', async () => {
      const target = last4;
      await callAndGuessWrong('c-5', '+16145550501', target);
      await callAndGuessWrong('c-6', '+16145550502', target);
      // A third number, which has never guessed at anything: the account is
      // what is set aside now, not the caller.
      const start = await call(base, '/api/telnyx/voice', { CallSid: 'c-7', From: '+16145550503', Direction: 'inbound' });
      assert.match(start.body, /<Gather/, 'the caller is let in');
      const entered = await call(base, actionOf(start.body), { CallSid: 'c-7', From: '+16145550503', Digits: target });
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
