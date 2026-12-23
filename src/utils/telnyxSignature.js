'use strict';

/**
 * Verifies a Telnyx webhook.
 *
 * Telnyx signs every webhook with Ed25519 over `<timestamp>|<raw body>` and
 * sends the signature base64 in `telnyx-signature-ed25519`, with the unix
 * seconds in `telnyx-timestamp`. The public key is on the portal, under the
 * application's own page.
 *
 * This matters more here than it does for mail. The voice line answers a
 * caller who has typed an account number and a date of birth, so an endpoint
 * that takes anything the internet posts at it is a balance oracle anyone can
 * sit and grind against. Checking the signature is what makes "a call" mean a
 * call Telnyx actually received.
 *
 * Node builds an Ed25519 key from the raw 32 bytes by wrapping them in the
 * SubjectPublicKeyInfo header below; there is no shorter way in without a
 * dependency.
 */

const crypto = require('crypto');

const TOLERANCE_SECONDS = 300;
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function header(headers, ...names) {
  for (const name of names) {
    const value = headers[name] || headers[name.toLowerCase()];
    if (value) return Array.isArray(value) ? value[0] : value;
  }
  return null;
}

/** An Ed25519 public key from the base64 the Telnyx portal shows. */
function publicKey(value) {
  const raw = Buffer.from(String(value || '').trim(), 'base64');
  if (raw.length !== 32) return null;
  try {
    return crypto.createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki',
    });
  } catch (err) {
    return null;
  }
}

/**
 * @param {string} key base64 Ed25519 public key from the Telnyx portal
 * @param {object} headers request headers
 * @param {Buffer|string} rawBody the exact bytes received
 * @returns {{ok: boolean, reason?: string}}
 */
function verify(key, headers, rawBody) {
  if (!key) return { ok: false, reason: 'no_public_key_configured' };

  const signature = header(headers, 'telnyx-signature-ed25519');
  const timestamp = header(headers, 'telnyx-timestamp');
  if (!signature || !timestamp) return { ok: false, reason: 'missing_signature_headers' };

  // A signature stays valid for ever without this: a request captured once
  // could be replayed at any time, and on this endpoint a replay is a second
  // free guess at somebody's date of birth.
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > TOLERANCE_SECONDS) return { ok: false, reason: 'timestamp_out_of_tolerance' };

  const pub = publicKey(key);
  if (!pub) return { ok: false, reason: 'public_key_unreadable' };

  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody == null ? '' : rawBody), 'utf8');
  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), body]);

  let provided;
  try {
    provided = Buffer.from(String(signature), 'base64');
  } catch (err) {
    return { ok: false, reason: 'signature_unreadable' };
  }
  if (provided.length !== 64) return { ok: false, reason: 'signature_unreadable' };

  const ok = crypto.verify(null, signed, pub, provided);
  return ok ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

/** Sign a body the way Telnyx would. For tests, and for nothing else. */
function sign(privateKeyPem, timestamp, rawBody) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const signed = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), body]);
  return crypto.sign(null, signed, privateKeyPem).toString('base64');
}

module.exports = { verify, sign, publicKey, TOLERANCE_SECONDS };
