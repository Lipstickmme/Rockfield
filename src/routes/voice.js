'use strict';

/**
 * The telephone line.
 *
 * Telnyx posts form-encoded by default and JSON when an application is set up
 * that way, so both are parsed here; `verify` keeps the exact bytes, because
 * the signature is over those and not over what a parser made of them.
 *
 * A bucket of its own, and a tight one. Telnyx comes from a handful of
 * addresses, so this is a backstop against a flood rather than the thing that
 * stops guessing - the signature check and the per-number lockout in the
 * controller do that.
 */

const express = require('express');
const limiter = require('../middleware/rateLimiter');
const voice = require('../controllers/voiceController');
const telnyxCalls = require('../bank/telnyxCalls');

const router = express.Router();

/*
 * Take the bytes before anything else can.
 *
 * express.urlencoded's `verify` only fires when Express is the thing reading
 * the stream. A serverless platform that parses the body itself before the
 * application is invoked leaves req.body populated and the stream spent, so
 * `verify` never runs, rawBody is never set, and the signature is then
 * checked against an empty buffer - which fails as signature_mismatch, the
 * one reason that reads like a wrong key. A correct key would be torn out
 * and replaced on the strength of it.
 *
 * So the bytes are read here, first, and the parsers below are given what
 * was read rather than the stream. Where the platform has already taken
 * them, that is recorded as what it is rather than left to look like a bad
 * signature.
 */
router.use((req, res, next) => {
  if (Buffer.isBuffer(req.rawBody) && req.rawBody.length) return next();
  if (!req.readable) {
    // Spent before we got here. Whether anything was in it is the useful
    // part: a populated req.body means the platform parsed and consumed it.
    req.rawBodyMissing = req.body && Object.keys(req.body).length ? 'consumed_by_platform' : 'empty_request';
    return next();
  }
  const chunks = [];
  let total = 0;
  req.on('data', (chunk) => {
    total += chunk.length;
    if (total <= 64 * 1024) chunks.push(chunk);
  });
  req.on('end', () => {
    req.rawBody = Buffer.concat(chunks);
    if (!req.rawBody.length) {
      req.rawBodyMissing = req.body && Object.keys(req.body).length ? 'consumed_by_platform' : 'empty_request';
    }
    next();
  });
  req.on('error', next);
});

/*
 * The body, from those same bytes.
 *
 * express.urlencoded and express.json read the stream, and the stream has
 * been read, so they would find an empty body and the line would take no
 * digits at all. Parsing here keeps the bytes the signature is over and the
 * values the call is driven by as two views of one thing, which is the
 * property that matters: a body that verifies but parses differently is
 * exactly the hole signing is meant to close.
 */
router.use((req, res, next) => {
  const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0);
  if (!raw.length) {
    if (!req.body) req.body = {};
    return next();
  }
  const type = String(req.headers['content-type'] || '').toLowerCase();
  try {
    if (type.includes('application/json')) {
      req.body = JSON.parse(raw.toString('utf8'));
    } else {
      req.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    }
  } catch (err) {
    // Unparseable is not fatal here: the signature check runs next and is
    // the thing entitled to refuse the request.
    req.body = {};
  }
  return next();
});
router.use(limiter.create({
  windowMs: 60_000,
  max: Number(process.env.TELNYX_VOICE_RATE_LIMIT) || 120,
  name: 'telnyx-voice',
}));

router.post('/voice', voice.handle);

/*
 * The same URL, opened in a browser.
 *
 * Pasting the webhook URL into the address bar is the first thing anybody
 * does when a call does not work, and until now it answered "Cannot GET",
 * which says nothing about the two things actually worth knowing: whether
 * this address reaches the bank at all, and whether the line is open.
 *
 * The www/apex question is the one it settles fastest. A webhook pointed at
 * a host that redirects is a webhook whose POST may never arrive with its
 * body intact, and the only way to tell from outside is to ask each host
 * what it is. So this reports the host it was reached on, verbatim.
 *
 * Nothing here is a secret or an oracle: whether a key is configured is
 * already in /api/health, no key material is read, and no call state, number
 * or balance is touched. A caller learns only that a telephone line exists,
 * which the telephone number itself already tells them.
 */
router.get('/voice', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    endpoint: 'rockfield-voice-webhook',
    reachedOn: String(req.headers['x-forwarded-host'] || req.headers.host || ''),
    expects: 'POST from Telnyx, form-encoded. TeXML requests are not signed.',
    callVerification: telnyxCalls.configured() ? 'on' : 'not configured',
    apiKeySet: Boolean(String(process.env.TELNYX_API_KEY || '').trim()),
    accountSidSet: Boolean(String(process.env.TELNYX_ACCOUNT_SID || '').trim()),
    encryptionKeySet: Boolean(process.env.BANK_ENCRYPTION_KEY),
    note: 'Point the TeXML application here, with Voice Method POST. Telnyx does not sign TeXML '
      + 'instruction requests, so the CallSid is confirmed with Telnyx instead, as Telnyx '
      + 'documents. If callVerification is not configured, every call is refused whatever else is '
      + 'right: set TELNYX_API_KEY and TELNYX_ACCOUNT_SID. TELNYX_PUBLIC_KEY is for signed '
      + 'webhooks and does not open this line. If reachedOn is not the host configured at Telnyx, '
      + 'the webhook is going through a redirect.',
  });
});

module.exports = router;
