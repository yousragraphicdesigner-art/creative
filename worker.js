// Cloudflare Pages Function: POST /api/order
// Handles:
//  1) Real email delivery with binary file attachments (Resend API)
//  2) WhatsApp Business Cloud API media uploads + order notification to owner
//  3) Automatic background WhatsApp receipt sent to customer's registered phone

function toBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('01') && digits.length === 11) return '20' + digits.slice(1);
  if (digits.startsWith('00')) return digits.slice(2);
  return digits;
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
  const textBody = [
    `طلب تصميم جديد من الموقع`,
    `-------------------------`,
    `الاسم: ${fields.client_name}`,
    `اسم البراند: ${fields.brand_name}`,
    `رقم واتساب العميل: ${fields.client_wa}`,
    `نوع الخدمة: ${fields.service_type}`,
    `الهوية البصرية: ${fields.brand_identity}`,
    `نوع التحويل: ${fields.transfer_type || '-'}`,
    `رقم التحويل: ${fields.transfer_number || '-'}`,
    `تفاصيل الطلب:`,
    fields.ad_details,
  ].join('\n');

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
      text: textBody,
      attachments,
    }),
  });
  return res.ok;
}

async function waUploadMedia(env, file) {
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('file', file, file.name || 'file');
  const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/media`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${env.WHATSAPP_TOKEN}` },
    body: fd,
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json.id || null;
}

async function waSendText(env, to, body) {
  const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    }),
  });
  return res.ok;
}

async function waSendMedia(env, to, file, mediaId, caption) {
  const isPdf = (file.type || '').includes('pdf') || (file.name || '').toLowerCase().endsWith('.pdf');
  const type = isPdf ? 'document' : 'image';
  const payload = {
    messaging_product: 'whatsapp',
    to,
    type,
    [type]: { id: mediaId, caption },
  };
  if (isPdf) payload[type].filename = file.name || 'receipt.pdf';

  const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  return res.ok;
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
    for (const [key, val] of formData.entries()) {
      if (val && typeof val === 'object' && typeof val.arrayBuffer === 'function' && val.size > 0) {
        files.push(val);
      }
    }

    const canWa = Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
    const canEmail = Boolean(env.RESEND_API_KEY && env.OWNER_EMAIL);
    let sent = false;

    if (channel === 'email') {
      if (canEmail) {
        sent = await sendEmailWithResend(env, fields, files);
      }
    } else if (channel === 'receipt') {
      const clientPhone = normalizePhone(fields.client_wa);
      if (canWa && clientPhone) {
        const receiptText = `مرحباً ${fields.client_name || ''} 👋\nتم التوصيل بيسرى مصممة الجرافيك وسيتم الرد عليك من خدمة العملاء خلال 24 ساعة.${fields.brand_name ? '\n• البراند: ' + fields.brand_name : ''}`;
        sent = await waSendText(env, clientPhone, receiptText);
      }
    } else {
      // 'whatsapp' full order + attachments to owner
      const ownerPhone = normalizePhone(env.OWNER_WHATSAPP);
      if (canWa && ownerPhone) {
        const msg = [
          `طلب تصميم جديد من الموقع`,
          `• الاسم: ${fields.client_name}`,
          `• اسم البراند: ${fields.brand_name}`,
          `• رقم واتساب العميل: ${fields.client_wa}`,
          `• نوع التصميم: ${fields.service_type}`,
          `• الهوية البصرية: ${fields.brand_identity}`,
          fields.transfer_type ? `• نوع التحويل: ${fields.transfer_type}` : '',
          fields.transfer_number ? `• رقم التحويل: ${fields.transfer_number}` : '',
          `• التفاصيل: ${fields.ad_details}`,
        ].filter(Boolean).join('\n');

        sent = await waSendText(env, ownerPhone, msg);
        for (const f of files) {
          const mediaId = await waUploadMedia(env, f);
          if (mediaId) {
            await waSendMedia(env, ownerPhone, f, mediaId, `مرفق طلب: ${fields.brand_name || fields.client_name}`);
          }
        }
      }
      // Also send backup email with attachments if configured
      if (!sent && canEmail) {
        sent = await sendEmailWithResend(env, fields, files);
      }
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
