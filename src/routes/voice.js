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

module.exports = router;
