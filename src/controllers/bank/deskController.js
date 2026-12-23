'use strict';

/**
 * The client services desk, as part of the staff console.
 *
 * Website enquiries, job applications, live chat and the shared mailbox used
 * to live only at /admin, where the browser read and wrote Supabase directly
 * as whoever was on the `admins` table - a second login, a second set of
 * permissions and a second idea of who staff are.
 *
 * These routes do the same work behind the console's own session: a member of
 * staff signed into the bank (role 'admin') reaches every desk job with the
 * one login, and the service-role key never leaves the server. The desk at
 * /desk still works for anyone who was using it.
 *
 * Supabase holds the desk's tables. Without it, enquiries and applications
 * fall back to the JSON files the public forms already write, and the two
 * conversation tabs say so rather than pretending to be empty.
 */

const storage = require('../../utils/storage');
const chatStore = require('../../utils/chatStore');
const siteSettings = require('../../utils/siteSettings');
const audit = require('../../bank/audit');
const { getSupabase } = require('../../utils/supabase');
const { asyncHandler, fail, trimmed } = require('../../bank/http');
const { sendReply } = require('../emailController');

const STATUSES = ['new', 'in_progress', 'closed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actorOf = (req) => ({ id: req.bankUser.id, email: req.bankUser.email, role: 'admin' });

/** The service-role client, or a 503 that says which value is missing. */
function supabaseOr503() {
  const supabase = getSupabase();
  if (!supabase) {
    throw fail(503, 'This needs Supabase. Set SUPABASE_URL and the service key on the deployment, then reload.');
  }
  return supabase;
}

const statusOr422 = (value) => {
  const status = String(value || '').trim();
  if (!STATUSES.includes(status)) throw fail(422, `Status must be one of: ${STATUSES.join(', ')}.`);
  return status;
};

const uuidOr422 = (value, what) => {
  const id = String(value || '').trim();
  if (!UUID.test(id)) throw fail(422, `That is not a ${what} id.`);
  return id;
};

/* ----------------------------------------------------------- enquiries --- */

const listEnquiries = asyncHandler(async (req, res) => {
  const supabase = getSupabase();
  if (!supabase) {
    const rows = await storage.enquiries.readAll();
    return res.json({
      storage: 'files',
      items: rows.map((row) => ({
        id: row.id,
        createdAt: row.receivedAt,
        name: row.name,
        email: row.email,
        company: row.company || '',
        service: row.service || '',
        message: row.message,
        status: 'new',
      })),
    });
  }
  const rows = await supabase.select('enquiries', 'select=*&order=created_at.desc&limit=200');
  res.json({
    storage: 'supabase',
    items: rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      name: row.name,
      email: row.email,
      company: row.company || '',
      service: row.service || '',
      message: row.message,
      status: row.status || 'new',
      notes: row.notes || '',
    })),
  });
});

const setEnquiryStatus = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'enquiry');
  const status = statusOr422(req.body && req.body.status);
  const rows = await supabase.update('enquiries', `id=eq.${encodeURIComponent(id)}`, { status });
  if (!rows.length) throw fail(404, 'That enquiry no longer exists.');
  await audit.log({ action: 'desk.enquiry_status', category: 'admin', actor: actorOf(req), req, meta: { id, status } });
  res.json({ ok: true, status });
});

/* -------------------------------------------------------- applications --- */

const listApplications = asyncHandler(async (req, res) => {
  const supabase = getSupabase();
  if (!supabase) {
    const rows = await storage.applications.readAll();
    return res.json({
      storage: 'files',
      items: rows.map((row) => ({
        id: row.id,
        createdAt: row.receivedAt,
        name: row.name,
        email: row.email,
        phone: row.phone || '',
        roleTitle: row.roleTitle || 'Speculative application',
        portfolio: row.portfolio || '',
        experience: row.experience || '',
        message: row.message,
        status: 'new',
      })),
    });
  }
  const rows = await supabase.select('applications', 'select=*&order=created_at.desc&limit=200');
  res.json({
    storage: 'supabase',
    items: rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      name: row.name,
      email: row.email,
      phone: row.phone || '',
      roleTitle: row.role_title || 'Speculative application',
      portfolio: row.portfolio || '',
      experience: row.experience || '',
      message: row.message,
      status: row.status || 'new',
      notes: row.notes || '',
    })),
  });
});

const setApplicationStatus = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'application');
  const status = statusOr422(req.body && req.body.status);
  const rows = await supabase.update('applications', `id=eq.${encodeURIComponent(id)}`, { status });
  if (!rows.length) throw fail(404, 'That application no longer exists.');
  await audit.log({ action: 'desk.application_status', category: 'admin', actor: actorOf(req), req, meta: { id, status } });
  res.json({ ok: true, status });
});

/* ------------------------------------------------------------ live chat --- */

const listChats = asyncHandler(async (req, res) => {
  const supabase = getSupabase();
  if (!supabase) return res.json({ storage: 'files', items: [] });
  const rows = await supabase.select('chat_sessions', 'select=*&order=last_message_at.desc&limit=200');
  res.json({
    storage: 'supabase',
    items: rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at,
      name: row.visitor_name || '',
      email: row.visitor_email || '',
      status: row.status || 'new',
      handedOver: Boolean(row.handled_by_agent),
    })),
  });
});

const chatMessages = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'conversation');
  const rows = await supabase.select(
    'chat_messages',
    `select=id,created_at,sender,body&session_id=eq.${encodeURIComponent(id)}&order=created_at.asc&limit=500`
  );
  res.json({
    items: rows.map((row) => ({ id: row.id, createdAt: row.created_at, sender: row.sender, body: row.body })),
  });
});

const replyChat = asyncHandler(async (req, res) => {
  supabaseOr503();
  const id = uuidOr422(req.params.id, 'conversation');
  const body = trimmed(req.body && req.body.body, 4000);
  if (!body) throw fail(422, 'A reply needs some text.');

  await chatStore.appendById(id, [{ role: 'agent', text: body }]);
  // Once a person has answered, the canned responder steps aside. The trigger
  // in the migration returns `status` to 'new' whenever the visitor speaks, so
  // this is its own column rather than something read off the status.
  const supabase = getSupabase();
  await supabase.update('chat_sessions', `id=eq.${encodeURIComponent(id)}`, {
    handled_by_agent: true,
    status: 'in_progress',
  });
  await audit.log({ action: 'desk.chat_replied', category: 'admin', actor: actorOf(req), req, meta: { id } });
  res.status(201).json({ ok: true });
});

const setChatStatus = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'conversation');
  const status = statusOr422(req.body && req.body.status);
  const rows = await supabase.update('chat_sessions', `id=eq.${encodeURIComponent(id)}`, { status });
  if (!rows.length) throw fail(404, 'That conversation no longer exists.');
  await audit.log({ action: 'desk.chat_status', category: 'admin', actor: actorOf(req), req, meta: { id, status } });
  res.json({ ok: true, status });
});

/* ----------------------------------------------------------------- mail --- */

const listMail = asyncHandler(async (req, res) => {
  const supabase = getSupabase();
  if (!supabase) return res.json({ storage: 'files', items: [] });
  let rows = [];
  try {
    rows = await supabase.select('email_threads', 'select=*&order=last_message_at.desc&limit=200');
  } catch (err) {
    // The mailbox tables arrive with 0002_email.sql. Without them the tab says
    // so rather than failing the whole console.
    return res.json({ storage: 'supabase', available: false, items: [] });
  }
  res.json({
    storage: 'supabase',
    available: true,
    items: rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at,
      subject: row.subject || '(no subject)',
      email: row.participant_email,
      name: row.participant_name || '',
      status: row.status || 'new',
    })),
  });
});

const mailThread = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'conversation');
  const rows = await supabase.select(
    'email_messages',
    `select=id,created_at,direction,from_email,from_name,to_email,subject,body_text` +
      `&thread_id=eq.${encodeURIComponent(id)}&order=created_at.asc&limit=200`
  );
  res.json({
    items: rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      direction: row.direction,
      fromEmail: row.from_email,
      fromName: row.from_name || '',
      toEmail: row.to_email,
      subject: row.subject || '',
      body: row.body_text || '',
    })),
  });
});

const replyMail = asyncHandler(async (req, res) => {
  const id = uuidOr422(req.params.id, 'conversation');
  const body = trimmed(req.body && req.body.body, 20000);
  if (!body) throw fail(422, 'A reply needs some text.');

  const sent = await sendReply(id, body);
  if (!sent.ok) throw fail(sent.status || 502, sent.message);
  await audit.log({ action: 'desk.mail_replied', category: 'admin', actor: actorOf(req), req, meta: { threadId: id } });
  res.status(201).json({ ok: true, messageId: sent.messageId || null });
});

const setMailStatus = asyncHandler(async (req, res) => {
  const supabase = supabaseOr503();
  const id = uuidOr422(req.params.id, 'conversation');
  const status = statusOr422(req.body && req.body.status);
  const rows = await supabase.update('email_threads', `id=eq.${encodeURIComponent(id)}`, { status });
  if (!rows.length) throw fail(404, 'That conversation no longer exists.');
  await audit.log({ action: 'desk.mail_status', category: 'admin', actor: actorOf(req), req, meta: { id, status } });
  res.json({ ok: true, status });
});

/* -------------------------------------------------------------- counts --- */

/** What the sidebar pips need: how much of each kind is waiting. */
const counts = asyncHandler(async (req, res) => {
  const supabase = getSupabase();
  if (!supabase) {
    const [enquiries, applications] = await Promise.all([
      storage.enquiries.readAll(),
      storage.applications.readAll(),
    ]);
    return res.json({ enquiries: enquiries.length, applications: applications.length, chat: 0, mail: 0 });
  }
  const openCount = async (table) => {
    try {
      const rows = await supabase.select(table, 'select=id&status=eq.new&limit=500');
      return rows.length;
    } catch (err) {
      return 0;
    }
  };
  const [enquiries, applications, chat, mail] = await Promise.all([
    openCount('enquiries'), openCount('applications'), openCount('chat_sessions'), openCount('email_threads'),
  ]);
  res.json({ enquiries, applications, chat, mail });
});

/** The contact block as the public site currently resolves it. */
const site = asyncHandler(async (req, res) => {
  res.json({ site: await siteSettings.read() });
});

module.exports = {
  listEnquiries,
  setEnquiryStatus,
  listApplications,
  setApplicationStatus,
  listChats,
  chatMessages,
  replyChat,
  setChatStatus,
  listMail,
  mailThread,
  replyMail,
  setMailStatus,
  counts,
  site,
};
