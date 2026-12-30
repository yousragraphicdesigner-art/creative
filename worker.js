// Cloudflare Workers Entrypoint: worker.js
// Serves Static Assets + handles POST /api/order:
//  1) Meta WhatsApp Business Cloud API (text + real media/PDF attachments)
//  2) Real email delivery with binary file attachments (Resend API)
//  3) Instant Telegram Bot delivery with full order details + photos/PDF attachments

const GRAPH_VERSION = 'v25.0';

function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function formatOrderText(fields) {
  return [
    `طلب تصميم جديد من الموقع`,
    `-------------------------`,
    `• الاسم: ${fields.client_name}`,
    `• اسم البراند: ${fields.brand_name}`,
    `• رقم واتساب العميل: ${fields.client_wa}`,
    `• نوع التصميم / الخدمة: ${fields.service_type}`,
    `• الهوية البصرية: ${fields.brand_identity}`,
    fields.transfer_type ? `• نوع التحويل: ${fields.transfer_type}` : '',
    fields.transfer_number ? `• رقم التحويل: ${fields.transfer_number}` : '',
    `• تفاصيل الطلب:`,
    fields.ad_details,
  ].filter(Boolean).join('\n');
}

async function waUploadMedia(phoneNumberId, token, file) {
  const name = file.name || 'attachment';
  const mime = file.type || 'application/octet-stream';
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', mime);
  fd.append('file', file, name);

  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` },
    body: fd,
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.id || null;
}

async function waSendText(phoneNumberId, token, to, text) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text },
    }),
  });
  return res.ok;
}

async function waSendMedia(phoneNumberId, token, to, mediaId, file, caption) {
  const name = file.name || 'attachment';
  const mime = (file.type || '').toLowerCase();
  const isImage = mime.startsWith('image/') && !name.toLowerCase().endsWith('.pdf');
  const type = isImage ? 'image' : 'document';

  const mediaPayload = isImage
    ? { id: mediaId, caption }
    : { id: mediaId, filename: name, caption };

  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type,
      [type]: mediaPayload,
    }),
  });
  return res.ok;
}

async function sendToWhatsApp(env, fields, files) {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID || !env.OWNER_WHATSAPP) return false;
  const token = env.WHATSAPP_TOKEN;
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID;
  const to = String(env.OWNER_WHATSAPP).replace(/\D/g, '');
  if (!to) return false;

  const text = formatOrderText(fields);
  let ok = await waSendText(phoneId, token, to, text);

  for (const file of files) {
    const mediaId = await waUploadMedia(phoneId, token, file);
    if (!mediaId) continue;
    const caption = `مرفق طلب: ${fields.brand_name || fields.client_name} (${file.name || 'ملف'})`;
    const mediaOk = await waSendMedia(phoneId, token, to, mediaId, file, caption);
    if (mediaOk) ok = true;
  }

  return ok;
}

async function sendEmailWithResend(env, fields, files) {
  if (!env.RESEND_API_KEY || !env.OWNER_EMAIL) return false;
  const fromEmail = env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
  const attachments = [];
  for (const file of files) {
    const buf = await file.arrayBuffer();
    attachments.push({
      filename: file.name || 'attachment',
      content: toBase64(buf),
    });
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [env.OWNER_EMAIL],
      subject: `طلب تصميم جديد — ${fields.brand_name || fields.client_name}`,
      text: formatOrderText(fields),
      attachments,
    }),
  });
  return res.ok;
}

async function sendToTelegram(env, fields, files) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return false;
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  const text = formatOrderText(fields);

  const msgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });

  let ok = msgRes.ok;

  for (const file of files) {
    const mime = (file.type || '').toLowerCase();
    const name = file.name || 'file';
    const isImage = mime.startsWith('image/') && !name.toLowerCase().endsWith('.pdf');
    const endpoint = isImage ? 'sendPhoto' : 'sendDocument';
    const fieldName = isImage ? 'photo' : 'document';

    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append(fieldName, file, name);
    fd.append('caption', `مرفق طلب: ${fields.brand_name || fields.client_name} (${name})`);

    const fRes = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
      method: 'POST',
      body: fd,
    });
    if (fRes.ok) ok = true;
  }

  return ok;
}

async function handleOrderPost(request, env) {
  try {
    const formData = await request.formData();
    const channel = String(formData.get('channel') || 'whatsapp');
    const fields = {
      client_name: String(formData.get('client_name') || '').trim(),
      brand_name: String(formData.get('brand_name') || '').trim(),
      client_wa: String(formData.get('client_wa') || '').trim(),
      service_type: String(formData.get('service_type') || '').trim(),
      brand_identity: String(formData.get('brand_identity') || '').trim(),
      transfer_type: String(formData.get('transfer_type') || '').trim(),
      transfer_number: String(formData.get('transfer_number') || '').trim(),
      ad_details: String(formData.get('ad_details') || '').trim(),
    };

    const files = [];
    for (const [, val] of formData.entries()) {
      if (val && typeof val === 'object' && typeof val.arrayBuffer === 'function' && val.size > 0) {
        files.push(val);
      }
    }

    const canWhatsApp = Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.OWNER_WHATSAPP);
    const canTelegram = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
    const canEmail = Boolean(env.RESEND_API_KEY && env.OWNER_EMAIL);
    let sent = false;

    if (channel === 'email') {
      if (canEmail) sent = await sendEmailWithResend(env, fields, files);
    } else if (channel === 'telegram') {
      if (canTelegram) sent = await sendToTelegram(env, fields, files);
    } else {
      if (canWhatsApp) sent = await sendToWhatsApp(env, fields, files);
    }

    if (!sent) {
      return new Response(JSON.stringify({ ok: false, reason: 'not_configured' }), {
        status: 501,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: 'server_error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/order' && request.method === 'POST') {
      return handleOrderPost(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
