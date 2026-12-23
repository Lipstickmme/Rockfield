'use strict';

/**
 * Text messages.
 *
 * Two providers, because the bank grew a Telnyx account for its telephone
 * line and texting from the number people are already ringing is both cheaper
 * and less confusing than texting from somewhere else. Telnyx is used when it
 * is configured; Pingram stays for deployments already on it.
 *
 * A no-op until one of them is configured, exactly like the email path: a bank
 * with no SMS provider still raises every alert, stores it, and shows it in
 * the customer's Alerts screen. Only the delivery is missing.
 *
 * WHAT GETS TEXTED. By default, one-time codes and nothing else. A code is
 * worth a text - it is useless after ten minutes and the customer is usually
 * standing there waiting for it - where a notice that a direct debit went out
 * is not worth waking a phone for, and a bank that texts about everything
 * trains its customers to ignore texts from it, which is the opposite of what
 * the codes need. Set `smsScope` to "all" at the console to text every alert
 * the customer has switched on.
 *
 * No SDK. Each provider is one POST, and this project carries one runtime
 * dependency on purpose.
 */

const PINGRAM_ENDPOINT = 'https://api.pingram.io/sms';
const TELNYX_ENDPOINT = 'https://api.telnyx.com/v2/messages';

/** How long to wait before giving up. An alert is not worth a hung request. */
const TIMEOUT_MS = 8000;

/**
 * Which provider to use, if any.
 *
 * Telnyx needs a number to send from as well as a key: its API rejects a
 * message with neither `from` nor a messaging profile, and a bank that thinks
 * it is texting codes but is not is worse than one that knows it cannot.
 */
function provider() {
  const telnyxFrom = process.env.TELNYX_SMS_FROM || process.env.BANK_SUPPORT_PHONE || '';
  if (process.env.TELNYX_API_KEY && (telnyxFrom || process.env.TELNYX_MESSAGING_PROFILE_ID)) {
    return {
      name: 'telnyx',
      url: process.env.TELNYX_SMS_URL || TELNYX_ENDPOINT,
      key: process.env.TELNYX_API_KEY,
      from: telnyxFrom,
      profile: process.env.TELNYX_MESSAGING_PROFILE_ID || '',
    };
  }
  if (process.env.PINGRAM_API_KEY) {
    return {
      name: 'pingram',
      url: process.env.PINGRAM_SMS_URL || PINGRAM_ENDPOINT,
      key: process.env.PINGRAM_API_KEY,
      from: process.env.PINGRAM_SMS_FROM || '',
    };
  }
  return null;
}

/** Whether texts can actually be delivered. */
const configured = () => Boolean(provider());

/**
 * A number a provider will accept.
 *
 * E.164: a plus and digits, nothing else. A number stored as "(614) 555-0184"
 * is a US number written for a human, so it gets a +1 - but only when it has
 * exactly ten digits, because guessing a country code for anything else is how
 * a text goes to a stranger.
 */
function toE164(raw, { defaultCountry = process.env.PINGRAM_DEFAULT_COUNTRY || '1' } = {}) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('+')) {
    const digits = value.slice(1).replace(/\D/g, '');
    return digits.length >= 8 ? `+${digits}` : '';
  }
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return `+${defaultCountry}${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  // Anything else is ambiguous. Better no text than the wrong recipient.
  return '';
}

/** The best number to text a customer on: their mobile, else their phone. */
function numberFor(user) {
  return toE164(user && (user.mobile || user.phone));
}

/** The body each provider wants. Both take one message and one recipient. */
function payloadFor(p, { number, message, type, userId }) {
  if (p.name === 'telnyx') {
    return {
      to: number,
      text: message,
      ...(p.from ? { from: p.from } : {}),
      ...(p.profile ? { messaging_profile_id: p.profile } : {}),
    };
  }
  return {
    type,
    to: { id: userId || number, number },
    sms: { message, ...(p.from ? { from: p.from } : {}) },
  };
}

/** The provider's own id for a message it accepted, for the alert row. */
function idFrom(p, parsed) {
  if (!parsed) return null;
  if (p.name === 'telnyx') return (parsed.data && parsed.data.id) || parsed.id || null;
  return parsed.id || parsed.messageId || null;
}

/**
 * Send one text.
 *
 * Resolves to a result rather than throwing: a failed alert must never take
 * down the request that raised it. `{ ok, skipped, id, provider, error }`.
 */
async function send({ to, message, type = 'bank_alert', userId }) {
  const p = provider();
  if (!p) return { ok: false, skipped: 'no SMS provider configured' };

  const number = toE164(to);
  if (!number) return { ok: false, skipped: 'no usable mobile number' };
  if (!message) return { ok: false, skipped: 'nothing to say' };

  const body = payloadFor(p, { number, message: String(message).slice(0, 1200), type, userId });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(p.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, provider: p.name, error: `${p.name} ${res.status} ${text.slice(0, 200)}` };
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch (err) { parsed = null; }
    return { ok: true, provider: p.name, id: idFrom(p, parsed) };
  } catch (err) {
    return {
      ok: false,
      provider: p.name,
      error: err.name === 'AbortError' ? `timed out after ${TIMEOUT_MS}ms` : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { send, configured, provider, toE164, numberFor, PINGRAM_ENDPOINT, TELNYX_ENDPOINT };
