'use strict';

/**
 * Proving that a TeXML request is about a real call.
 *
 * Telnyx does not sign TeXML instruction requests. Ed25519 signing covers
 * "products that document" it, and TeXML is not one of them - there is no
 * telnyx-signature-ed25519 header on these at all. What Telnyx documents
 * instead, under Best Practices for instruction fetching, is:
 *
 *   Always verify the CallSid parameter to ensure the request is legitimate
 *
 * So that is what this does: ask Telnyx whether the call exists on the
 * account. A stranger posting invented parameters at the webhook cannot
 * conjure a CallSid that Telnyx will confirm, and without that confirmation
 * the bank reads out nothing.
 *
 * It is one request per telephone call, not per keypress. The first
 * instruction request is verified here; every step after it carries the
 * sealed state this application issued, which is authenticated by its own
 * encryption. That keeps a voice path quick, which Telnyx asks for, without
 * leaving the later steps unprotected.
 */

const BASE = () => String(process.env.TELNYX_TEXML_API_URL || 'https://api.telnyx.com/v2/texml').replace(/\/+$/, '');
const TIMEOUT_MS = 3000;

/** Whether the pieces needed to check a call are present. */
function configured() {
  return Boolean(String(process.env.TELNYX_API_KEY || '').trim())
    && Boolean(String(process.env.TELNYX_ACCOUNT_SID || '').trim());
}

/**
 * Ask Telnyx about one call.
 *
 * Fails closed on anything that is not a clear yes. A timeout or an outage
 * at the provider stops the line rather than opening it: the alternative is
 * that the one way to read a stranger a balance is to make this request
 * fail, which is not a property worth having on a bank.
 */
async function verify(callSid) {
  const key = String(process.env.TELNYX_API_KEY || '').trim();
  const account = String(process.env.TELNYX_ACCOUNT_SID || '').trim();
  if (!key || !account) return { ok: false, reason: 'call_verification_not_configured' };

  const sid = String(callSid || '').trim();
  if (!sid) return { ok: false, reason: 'no_call_id' };

  const url = `${BASE()}/Accounts/${encodeURIComponent(account)}/Calls/${encodeURIComponent(sid)}`;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: stop.signal,
    });
    if (res.status === 200) return { ok: true };
    if (res.status === 404) return { ok: false, reason: 'call_not_found' };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'api_key_rejected' };
    return { ok: false, reason: `telnyx_said_${res.status}` };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? 'verification_timed_out' : 'verification_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The account a request claims to be from, against the one we expect.
 *
 * A request that names no account passes. Telnyx documents AccountSid as
 * always present, so this is about not inventing a second way for a real
 * call to fail: the checks that actually hold the line are the confirmed
 * CallSid on the first step and the sealed state on every step after it,
 * and neither needs this one. Where an account is named and is the wrong
 * one, that is a clear no.
 */
function accountMatches(accountSid) {
  const expected = String(process.env.TELNYX_ACCOUNT_SID || '').trim();
  const claimed = String(accountSid || '').trim();
  if (!expected || !claimed) return true;
  return claimed === expected;
}

module.exports = { verify, configured, accountMatches, BASE, TIMEOUT_MS };
