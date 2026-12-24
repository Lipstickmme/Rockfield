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

const router = express.Router();

const keepRaw = (req, res, buf) => { req.rawBody = buf; };

router.use(express.urlencoded({ extended: false, limit: '64kb', verify: keepRaw }));
router.use(express.json({ limit: '64kb', verify: keepRaw }));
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
    expects: 'POST from Telnyx, form-encoded or JSON, signed with your account public key',
    publicKeySet: Boolean(String(process.env.TELNYX_PUBLIC_KEY || '').trim()),
    encryptionKeySet: Boolean(process.env.BANK_ENCRYPTION_KEY),
    note: 'Point the TeXML application here, with Voice Method POST. If reachedOn is not the '
      + 'host configured at Telnyx, the webhook is going through a redirect. If publicKeySet is '
      + 'false, every call is refused with 401 whatever else is right.',
  });
});

module.exports = router;
