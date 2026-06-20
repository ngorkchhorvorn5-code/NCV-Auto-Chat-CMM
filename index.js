/**
 * NCV Digital — Facebook Page Auto Reply Backend
 * Handles: Page comments + Messenger DMs
 * Flow: Webhook -> Keyword match -> Fixed reply OR Claude AI fallback -> Reply -> Sync lead to Supabase
 */

require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const { handleCommentEvent, handleMessageEvent } = require('./handlers');

const app = express();

// IMPORTANT: capture raw body for signature verification, then parse JSON
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN;
const APP_SECRET = process.env.FB_APP_SECRET;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY // service role key (server-side only, never expose to browser)
);
app.locals.supabase = supabase;

// ── Health check ──────────────────────────────────────────
app.get('/', (req, res) => {
  res.send('NCV FB Auto-Reply backend is running.');
});

// ── Webhook verification (Meta calls this once when you set up the webhook) ──
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified.');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ── Signature verification middleware ─────────────────────
function verifySignature(req, res, next) {
  const signature = req.get('X-Hub-Signature-256');
  if (!signature || !APP_SECRET) {
    console.warn('Missing signature or app secret — rejecting.');
    return res.sendStatus(401);
  }
  const expected = 'sha256=' + crypto
    .createHmac('sha256', APP_SECRET)
    .update(req.rawBody)
    .digest('hex');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    console.warn('Signature mismatch — rejecting.');
    return res.sendStatus(401);
  }
  next();
}

// ── Main webhook receiver (Meta POSTs events here) ────────
app.post('/webhook', verifySignature, async (req, res) => {
  // Respond fast — Meta expects 200 within a few seconds, do real work async
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body.object !== 'page') return;

    for (const entry of body.entry || []) {
      const pageId = entry.id;

      // Page feed events (comments)
      for (const change of entry.changes || []) {
        if (change.field === 'feed' && change.value?.item === 'comment') {
          await handleCommentEvent(app.locals.supabase, pageId, change.value);
        }
      }

      // Messenger events (DMs)
      for (const messaging of entry.messaging || []) {
        if (messaging.message && !messaging.message.is_echo) {
          await handleMessageEvent(app.locals.supabase, pageId, messaging);
        }
      }
    }
  } catch (err) {
    console.error('Error processing webhook event:', err);
  }
});

app.listen(PORT, () => {
  console.log(`NCV FB Auto-Reply backend listening on port ${PORT}`);
});
