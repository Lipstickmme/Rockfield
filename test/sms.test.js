'use strict';

/**
 * One-time codes by text.
 *
 * The bank already emailed its codes. The text is the same code going to the
 * same person by a faster route, and the things that can go wrong with it are
 * not the things that go wrong with email:
 *
 *   - it can go to the wrong number, because a number written for a human
 *     ("(614) 555-0184") is not a number an API will take, and guessing at a
 *     country code is how a code reaches a stranger;
 *   - it can go out about everything, which teaches customers to ignore texts
 *     from their bank, which is the opposite of what a code needs;
 *   - it can read like a phishing message, which teaches them to act on ones
 *     that are.
 *
 * So that is what is tested here, against a stand-in for the provider rather
 * than against Telnyx itself.
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rockfield-sms-'));
process.env.DATA_DIR = DATA_DIR;
process.env.BANK_ENCRYPTION_KEY = 'sms-test-encryption-key';
process.env.BANK_COOKIE_INSECURE = '1';
delete process.env.RESEND_API_KEY;
delete process.env.SUPABASE_URL;
delete process.env.PINGRAM_API_KEY;
delete process.env.TELNYX_API_KEY;

let failures = 0;
const check = async (what, fn) => {
  try {
    await fn();
    console.log(`  ok  ${what}`);
  } catch (err) {
    failures += 1;
    console.error(`  FAIL  ${what}\n        ${err.message}`);
  }
};

/** A stand-in for a provider, which records what it was asked to send. */
async function provider() {
  const sent = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      sent.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":{"id":"msg_abc"}}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { sent, url: `http://127.0.0.1:${server.address().port}/v2/messages`, close: () => server.close() };
}

(async () => {
  const sms = require(path.join(ROOT, 'src/bank/sms'));

  await check('a number written for a human is normalised, and a doubtful one is not sent at all', () => {
    assert.strictEqual(sms.toE164('(614) 555-0184'), '+16145550184');
    assert.strictEqual(sms.toE164('614-555-0184'), '+16145550184');
    assert.strictEqual(sms.toE164('16145550184'), '+16145550184');
    assert.strictEqual(sms.toE164('+44 20 7946 0958'), '+442079460958', 'a number that says its country keeps it');
    assert.strictEqual(sms.toE164('5550184'), '', 'seven digits could be anywhere: better no text than a stranger');
    assert.strictEqual(sms.toE164('ask me'), '');
    assert.strictEqual(sms.toE164(''), '');
    assert.strictEqual(sms.numberFor({ phone: '614-555-0101', mobile: '614-555-0199' }), '+16145550199',
      'the mobile wins, because that is the one a text reaches');
  });

  await check('with nothing configured the bank still raises alerts, and says the text was not sent', async () => {
    assert.strictEqual(sms.configured(), false);
    const out = await sms.send({ to: '+16145550184', message: 'hello' });
    assert.strictEqual(out.ok, false);
    assert.match(out.skipped, /no SMS provider/);
  });

  await check('Telnyx is used when it is configured, in the shape its API takes', async () => {
    const p = await provider();
    process.env.TELNYX_API_KEY = 'KEY_test';
    process.env.TELNYX_SMS_FROM = '+16205824212';
    process.env.TELNYX_SMS_URL = p.url;
    try {
      assert.strictEqual(sms.provider().name, 'telnyx');
      const out = await sms.send({ to: '(614) 555-0184', message: 'Your code is 123456' });
      assert.strictEqual(out.ok, true, JSON.stringify(out));
      assert.strictEqual(out.provider, 'telnyx');
      assert.strictEqual(out.id, 'msg_abc', 'the provider id is kept, so a delivery can be chased');
      assert.strictEqual(p.sent.length, 1);
      assert.strictEqual(p.sent[0].auth, 'Bearer KEY_test');
      assert.deepStrictEqual(p.sent[0].body, {
        to: '+16145550184', text: 'Your code is 123456', from: '+16205824212',
      });
    } finally {
      p.close();
    }
  });

  await check('Telnyx without a number to send from is not used, rather than failing quietly', () => {
    const from = process.env.TELNYX_SMS_FROM;
    const supportPhone = process.env.BANK_SUPPORT_PHONE;
    delete process.env.TELNYX_SMS_FROM;
    delete process.env.BANK_SUPPORT_PHONE;
    try {
      assert.strictEqual(sms.provider(), null, 'a key alone is not enough to send');
      process.env.BANK_SUPPORT_PHONE = '+16205824212';
      assert.strictEqual(sms.provider().name, 'telnyx', 'the published number is the obvious one to text from');
      assert.strictEqual(sms.provider().from, '+16205824212');
    } finally {
      process.env.TELNYX_SMS_FROM = from;
      if (supportPhone) process.env.BANK_SUPPORT_PHONE = supportPhone;
      else delete process.env.BANK_SUPPORT_PHONE;
    }
  });

  await check('Pingram still works where it is the one configured', async () => {
    const p = await provider();
    const key = process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_API_KEY;
    process.env.PINGRAM_API_KEY = 'pingram_sk_test';
    process.env.PINGRAM_SMS_URL = p.url;
    try {
      assert.strictEqual(sms.provider().name, 'pingram');
      const out = await sms.send({ to: '+16145550184', message: 'hello', userId: 'u1' });
      assert.strictEqual(out.ok, true);
      assert.deepStrictEqual(p.sent[0].body.to, { id: 'u1', number: '+16145550184' });
      assert.strictEqual(p.sent[0].body.sms.message, 'hello');
    } finally {
      p.close();
      delete process.env.PINGRAM_API_KEY;
      delete process.env.PINGRAM_SMS_URL;
      process.env.TELNYX_API_KEY = key;
    }
  });

  /* ------------------------------------------- what actually gets texted -- */

  const { db } = require(path.join(ROOT, 'src/bank/db'));
  const alerts = require(path.join(ROOT, 'src/bank/alerts'));
  const settings = require(path.join(ROOT, 'src/bank/settings'));
  const users = require(path.join(ROOT, 'src/bank/users'));

  const { user } = await users.createUser({
    email: 'texter@example.test', firstName: 'Tess', lastName: 'Texter',
    password: 'Rockfield#Text2026', mobile: '(614) 555-0184', role: 'customer',
  });

  await check('a one-time code is texted, and reads like a code and not like a phishing message', async () => {
    const p = await provider();
    process.env.TELNYX_SMS_URL = p.url;
    process.env.TELNYX_SMS_FROM = '+16205824212';
    try {
      await alerts.notifyUser(user, 'login_new_device', {
        force: true,
        oneTimeCode: { code: '482913', purpose: 'signing in', minutes: 10 },
        subject: 'Your sign-in code: 482913',
        intro: 'Enter 482913 to finish signing in.',
      });
      assert.strictEqual(p.sent.length, 1, 'one text');
      const text = p.sent[0].body.text;
      assert.ok(text.startsWith('482913'), `the code comes first, for the lock screen: ${text}`);
      assert.match(text, /signing in/, 'it says what it is for');
      assert.match(text, /expires in 10 minutes/);
      assert.match(text, /never call or text you to ask for it/i, 'and it says the sentence that stops the scam');
      assert.doesNotMatch(text, /https?:\/\//, 'no link: a bank with links in its texts trains its customers to be phished');
      assert.ok(text.length <= 320, 'it fits');
    } finally {
      p.close();
    }
  });

  await check('an ordinary alert is not texted, so a code still means something', async () => {
    const p = await provider();
    process.env.TELNYX_SMS_URL = p.url;
    try {
      await alerts.notifyUser(user, 'deposit_posted', {
        force: true, subject: 'Money in', intro: 'A credit landed.',
      });
      assert.strictEqual(p.sent.length, 0, 'codes only, by default');
      const stored = await db.alerts.find({ user_id: user.id, type: 'deposit_posted' });
      assert.strictEqual(stored.length, 1, 'but it is still raised, stored and shown in the app');
      assert.strictEqual(stored[0].channel, 'email', 'and honest about where it went');
    } finally {
      p.close();
    }
  });

  await check('an operator who wants everything texted can have it', async () => {
    const p = await provider();
    process.env.TELNYX_SMS_URL = p.url;
    await settings.save({ smsScope: 'all' });
    try {
      await alerts.notifyUser(user, 'deposit_posted', {
        force: true, subject: 'Money in', intro: 'A credit landed.',
      });
      assert.strictEqual(p.sent.length, 1);
      assert.match(p.sent[0].body.text, /credit landed/i);
    } finally {
      p.close();
      await settings.save({ smsScope: 'otp' });
    }
  });

  await check('a customer who has turned texts off is not texted, code or not', async () => {
    const p = await provider();
    process.env.TELNYX_SMS_URL = p.url;
    try {
      await db.users.update(user.id, { sms_alerts: false });
      const quiet = await db.users.findById(user.id);
      await alerts.notifyUser(quiet, 'login_new_device', {
        force: true,
        oneTimeCode: { code: '111111', purpose: 'signing in' },
        subject: 'Your sign-in code: 111111',
      });
      assert.strictEqual(p.sent.length, 0);
      await db.users.update(user.id, { sms_alerts: true });
    } finally {
      p.close();
    }
  });

  await check('a customer with no number on file is emailed and nothing else', async () => {
    const p = await provider();
    process.env.TELNYX_SMS_URL = p.url;
    try {
      const { user: noPhone } = await users.createUser({
        email: 'nophone@example.test', firstName: 'No', lastName: 'Phone',
        password: 'Rockfield#None2026', role: 'customer',
      });
      const raised = await alerts.notifyUser(noPhone, 'login_new_device', {
        force: true,
        oneTimeCode: { code: '222222', purpose: 'signing in' },
        subject: 'Your sign-in code: 222222',
      });
      assert.strictEqual(p.sent.length, 0);
      assert.strictEqual(raised.channel, 'email');
    } finally {
      p.close();
    }
  });

  await check('a provider that is down does not take the sign-in down with it', async () => {
    process.env.TELNYX_SMS_URL = 'http://127.0.0.1:1/v2/messages';
    const raised = await alerts.notifyUser(user, 'login_new_device', {
      force: true,
      oneTimeCode: { code: '333333', purpose: 'signing in' },
      subject: 'Your sign-in code: 333333',
    });
    assert.ok(raised && raised.id, 'the alert is still raised');
    const stored = await db.alerts.findById(raised.id);
    assert.notStrictEqual(stored.status, 'failed', 'and the email it did send is not recorded as a failure');
  });

  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  if (failures) {
    console.error(`\n${failures} SMS test(s) failed`);
    process.exit(1);
  }
  console.log('\n  text message tests passed');
  process.exit(0);
})().catch((err) => {
  console.error('\nFAILED:', err);
  process.exit(1);
});
