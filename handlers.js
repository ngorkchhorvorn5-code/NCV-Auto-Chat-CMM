/**
 * Event handlers for FB comments and Messenger DMs.
 * Pipeline: load rules -> match keyword -> fixed reply OR AI fallback -> send reply -> sync lead
 */

const axios = require('axios');
const Anthropic = require('@anthropic-ai/sdk');

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const GRAPH_API_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

// ── Load business config for a given Facebook Page ────────
async function loadBusinessConfig(supabase, pageId) {
  const { data: pageConn } = await supabase
    .from('fb_page_connections')
    .select('*')
    .eq('fb_page_id', pageId)
    .single();

  if (!pageConn) {
    console.warn(`No business connected to page ${pageId}`);
    return null;
  }

  const { data: rulesRows } = await supabase
    .from('fb_keyword_rules')
    .select('rule_json')
    .eq('business_pin', pageConn.business_pin)
    .eq('active', true);

  const { data: aiSettings } = await supabase
    .from('fb_ai_settings')
    .select('*')
    .eq('business_pin', pageConn.business_pin)
    .single();

  return {
    pageConn,
    rules: (rulesRows || []).map(r => r.rule_json),
    aiSettings: aiSettings || {}
  };
}

// ── Keyword matching ───────────────────────────────────────
function matchKeyword(text, rules) {
  const lower = text.toLowerCase().trim();
  // sort by priority ascending (1 = highest priority)
  const sorted = [...rules].sort((a, b) => (a.priority || 99) - (b.priority || 99));

  for (const rule of sorted) {
    const allKeywords = [...(rule.keywords_km || []), ...(rule.keywords_en || [])];
    for (const kw of allKeywords) {
      const kwLower = kw.toLowerCase();
      if (rule.match_type === 'exact_or_starts') {
        if (lower === kwLower || lower.startsWith(kwLower)) return rule;
      } else {
        // default: contains
        if (lower.includes(kwLower)) return rule;
      }
    }
  }
  return null;
}

// ── Escalation check ────────────────────────────────────────
function shouldEscalate(text, settings) {
  const lower = text.toLowerCase();
  const keywords = [
    ...(settings.escalate_to_human_keywords_km || []),
    ...(settings.escalate_to_human_keywords_en || [])
  ];
  return keywords.some(kw => lower.includes(kw.toLowerCase()));
}

// ── Detect Khmer vs English ────────────────────────────────
function detectLang(text) {
  return /[\u1780-\u17FF]/.test(text) ? 'km' : 'en';
}

// ── AI fallback reply ──────────────────────────────────────
async function generateAIReply(message, aiSettings, conversationHistory = '') {
  const lang = detectLang(message);
  const systemPrompt = `You are a friendly, helpful customer service assistant for a Cambodian SME business${aiSettings.business_type ? ' selling ' + aiSettings.business_type : ''}. Reply in the SAME language the customer used (Khmer or English — detected language: ${lang}). Keep replies SHORT (under 3 sentences), warm, and always end by either answering their question or asking ONE clarifying question to move toward a sale. Never make up prices or promises not in the business context. If you genuinely cannot answer, politely say a team member will follow up shortly.

Business context:
${aiSettings.business_context || 'No additional context provided.'}

Recent conversation:
${conversationHistory || 'This is the first message.'}`;

  const resp = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 200,
    system: systemPrompt,
    messages: [{ role: 'user', content: message }]
  });

  return resp.content?.[0]?.text?.trim() || (lang === 'km'
    ? 'សូមអភ័យទោស! បុគ្គលិកនឹងឆ្លើយតបបន្ថែមឆាប់ៗនេះ។'
    : 'Sorry! A team member will follow up with you shortly.');
}

// ── Send reply: Comment ────────────────────────────────────
async function replyToComment(commentId, message, pageAccessToken) {
  await axios.post(`${GRAPH_BASE}/${commentId}/comments`, {
    message,
    access_token: pageAccessToken
  });
}

// ── Send reply: Messenger DM ───────────────────────────────
async function sendMessengerReply(recipientPsid, message, pageAccessToken) {
  await axios.post(`${GRAPH_BASE}/me/messages`, {
    recipient: { id: recipientPsid },
    message: { text: message }
  }, {
    params: { access_token: pageAccessToken }
  });
}

// ── Sync lead to NCV SME OS (ncv_data table, leads array) ──
async function syncLeadToNCV(supabase, businessPin, name, psid, source, status = 'new') {
  const { data: row } = await supabase
    .from('ncv_data')
    .select('data')
    .eq('pin', businessPin)
    .single();

  if (!row) {
    console.warn(`No ncv_data row found for business_pin ${businessPin}`);
    return;
  }

  const bizData = row.data;
  if (!bizData.leads) bizData.leads = [];

  const existing = bizData.leads.find(l => l.fbPsid === psid);
  if (existing) {
    existing.orders = existing.orders || 0;
    existing.st = status;
  } else {
    bizData.leads.push({
      n: name || 'Facebook User',
      phone: '',
      loc: '',
      src: 'fb',
      st: status,
      id: Date.now(),
      auto: true,
      fbPsid: psid,
      orders: 0,
      date: new Date().toISOString().slice(0, 10)
    });
  }

  await supabase
    .from('ncv_data')
    .update({ data: bizData, updated_at: new Date().toISOString() })
    .eq('pin', businessPin);
}

// ── Log conversation to fb_conversations table ─────────────
async function logConversation(supabase, fields) {
  await supabase.from('fb_conversations').insert(fields);
}

// ════════════════════════════════════════════════════════════
// MAIN HANDLER: Comment event
// ════════════════════════════════════════════════════════════
async function handleCommentEvent(supabase, pageId, value) {
  const config = await loadBusinessConfig(supabase, pageId);
  if (!config) return;
  const { pageConn, rules, aiSettings } = config;

  const commentId = value.comment_id;
  const senderName = value.from?.name || 'Facebook User';
  const senderPsid = value.from?.id || '';
  const text = value.message || '';

  if (!text) return;

  // Don't reply to the page's own comments
  if (senderPsid === pageId) return;

  const lang = detectLang(text);
  const escalate = shouldEscalate(text, aiSettings);

  let replyText, matchedRuleId, replyMethod;
  const matched = matchKeyword(text, rules);

  if (escalate) {
    replyText = lang === 'km'
      ? 'សូមអភ័យទោសចំពោះបញ្ហានេះ! 🙏 ក្រុមការងាររបស់យើងនឹងទាក់ទងបងវិញដោយផ្ទាល់ឆាប់ៗនេះ។'
      : 'We are sorry for the trouble! 🙏 Our team will reach out to you directly very soon.';
    matchedRuleId = 'escalation';
    replyMethod = 'escalation';
  } else if (matched) {
    replyText = lang === 'km' ? matched.reply_comment_km : matched.reply_comment_en;
    matchedRuleId = matched.id;
    replyMethod = 'keyword';
  } else if (aiSettings.ai_enabled !== false) {
    replyText = await generateAIReply(text, aiSettings);
    replyMethod = 'ai';
  } else {
    return; // AI disabled and no keyword match — stay silent
  }

  // Reply on the comment
  await replyToComment(commentId, replyText, pageConn.page_access_token);

  // If the matched rule wants a DM too, send it
  if (matched?.action === 'send_dm_if_comment' && senderPsid) {
    const dmText = lang === 'km' ? matched.reply_dm_km : matched.reply_dm_en;
    if (dmText) {
      await sendMessengerReply(senderPsid, dmText, pageConn.page_access_token);
    }
  }

  // Sync lead
  const leadStatus = matched?.creates_lead ? (matched.lead_status || 'ordered') : 'new';
  await syncLeadToNCV(supabase, pageConn.business_pin, senderName, senderPsid, 'comment', leadStatus);

  // Log
  await logConversation(supabase, {
    business_pin: pageConn.business_pin,
    fb_page_id: pageId,
    source_type: 'comment',
    sender_psid: senderPsid,
    sender_name: senderName,
    message_text: text,
    matched_rule_id: matchedRuleId,
    reply_text: replyText,
    reply_sent: true,
    reply_method: replyMethod,
    lead_created: true,
    escalated: escalate
  });
}

// ════════════════════════════════════════════════════════════
// MAIN HANDLER: Messenger DM event
// ════════════════════════════════════════════════════════════
async function handleMessageEvent(supabase, pageId, messaging) {
  const config = await loadBusinessConfig(supabase, pageId);
  if (!config) return;
  const { pageConn, rules, aiSettings } = config;

  const senderPsid = messaging.sender?.id;
  const text = messaging.message?.text || '';
  if (!text || !senderPsid) return;

  const lang = detectLang(text);
  const escalate = shouldEscalate(text, aiSettings);

  let replyText, matchedRuleId, replyMethod;
  const matched = matchKeyword(text, rules);

  if (escalate) {
    replyText = lang === 'km'
      ? 'សូមអភ័យទោសចំពោះបញ្ហានេះ! 🙏 ក្រុមការងាររបស់យើងនឹងទាក់ទងបងវិញដោយផ្ទាល់ឆាប់ៗនេះ។'
      : 'We are sorry for the trouble! 🙏 Our team will reach out to you directly very soon.';
    matchedRuleId = 'escalation';
    replyMethod = 'escalation';
  } else if (matched) {
    replyText = lang === 'km' ? matched.reply_dm_km : matched.reply_dm_en;
    matchedRuleId = matched.id;
    replyMethod = 'keyword';
  } else if (aiSettings.ai_enabled !== false) {
    replyText = await generateAIReply(text, aiSettings);
    replyMethod = 'ai';
  } else {
    return;
  }

  await sendMessengerReply(senderPsid, replyText, pageConn.page_access_token);

  const leadStatus = matched?.creates_lead ? (matched.lead_status || 'ordered') : 'new';
  await syncLeadToNCV(supabase, pageConn.business_pin, 'Facebook User', senderPsid, 'chat', leadStatus);

  await logConversation(supabase, {
    business_pin: pageConn.business_pin,
    fb_page_id: pageId,
    source_type: 'message',
    sender_psid: senderPsid,
    sender_name: 'Facebook User',
    message_text: text,
    matched_rule_id: matchedRuleId,
    reply_text: replyText,
    reply_sent: true,
    reply_method: replyMethod,
    lead_created: true,
    escalated: escalate
  });
}

module.exports = { handleCommentEvent, handleMessageEvent };
