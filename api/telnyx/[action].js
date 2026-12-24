'use strict';

// See api/inbound/resend.js for why this file exists.
//
// Without it /api/telnyx/voice is two segments deep, so Vercel's edge router
// answers 404 before Express is reached, and Telnyx plays "an application
// error has occurred" to the caller. The webhook then looks broken in every
// way except the one that is true: it was never served at all.

module.exports = require('../../src/api-app');
