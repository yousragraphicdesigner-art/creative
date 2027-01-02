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

function inferMimeType(file) {
  const raw = String(file.type || '').toLowerCase().trim();
  if (raw && raw !== 'application/octet-stream') return raw;
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.pdf')) return 'application/pdf';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.heif')) return 'image/heif';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.txt')) return 'text/plain';
  if (name.endsWith('.doc')) return 'application/msword';
  if (name.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (name.endsWith('.xls')) return 'application/vnd.ms-excel';
  if (name.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (name.endsWith('.ppt')) return 'application/vnd.ms-powerpoint';
  if (name.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (name.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function formatOrderText(fields) {
  return [
    `طلب تصميم جديد من الموقع`,
    `-------------------------`,
    `• الاسم: ${fields.client_name}`,
    `• اسم البراند: ${fields.brand_name}`,
    `• رقم واتساب العميل: ${fields.client_wa}`,
    (() => {
      let digits = String(fields.client_wa || '').replace(/\D/g, '');
      if (digits.startsWith('01') && digits.length === 11) digits = '20' + digits.slice(1);
      else if (digits.startsWith('00')) digits = digits.slice(2);
      return digits.length >= 10 ? `• محادثة مباشرة مع العميل: https://wa.me/${digits}` : '';
    })(),
    `• نوع التصميم / الخدمة: ${fields.service_type}`,
    `• الهوية البصرية: ${fields.brand_identity}`,
    fields.transfer_type ? `• نوع التحويل: ${fields.transfer_type}` : '',
    fields.transfer_number ? `• رقم التحويل: ${fields.transfer_number}` : '',
    `• تفاصيل الطلب:`,
    fields.ad_details,
  ].filter(Boolean).join('\n');
}

async function waUploadMedia(phoneNumberId, token, file, mime) {
  const name = file.name || 'attachment';
  const buf = await file.arrayBuffer();
  const blob = new Blob([buf], { type: mime });
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', mime);
  fd.append('file', blob, name);

  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/media`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` },
    body: fd,
  });
  const text = await res.text();
  if (!res.ok) {
    return { id: null, error: `upload_http_${res.status}: ${text.slice(0, 180)}` };
  }
  try {
    const data = JSON.parse(text);
    return { id: data.id || null, error: data.id ? null : 'missing_media_id' };
  } catch {
    return { id: null, error: 'invalid_json_upload' };
  }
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
  const body = await res.text();
  return { ok: res.ok, error: res.ok ? null : `HTTP ${res.status}: ${body.slice(0, 260)}` };
}

async function waSendMedia(phoneNumberId, token, to, mediaId, file, mime, caption) {
  const name = file.name || 'attachment';
  // WhatsApp Cloud API strictly supports JPEG/PNG as type='image';
  // send PDFs, HEIC, WebP, Office files, etc. as type='document' so Meta accepts them cleanly.
  const isNativeWaImage = mime === 'image/jpeg' || mime === 'image/png';
  const type = isNativeWaImage ? 'image' : 'document';

  const mediaPayload = isNativeWaImage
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
  const body = await res.text();
  return { ok: res.ok, error: res.ok ? null : `send_http_${res.status}: ${body.slice(0, 180)}` };
}

async function sendToWhatsApp(env, fields, files) {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID || !env.OWNER_WHATSAPP) {
    return { ok: false, filesSent: 0, fileErrors: [] };
  }
  const token = env.WHATSAPP_TOKEN;
  const phoneId = env.WHATSAPP_PHONE_NUMBER_ID;
  const to = String(env.OWNER_WHATSAPP).replace(/\D/g, '');
  if (!to) return { ok: false, filesSent: 0, fileErrors: [] };

  const text = formatOrderText(fields);
  const txtRes = await waSendText(phoneId, token, to, text);
  let ok = txtRes.ok;
  const textError = txtRes.error;
  let filesSent = 0;
  const fileErrors = [];

  for (const file of files) {
    const mime = inferMimeType(file);
    // WhatsApp Cloud API accepts document/image media cleanly when uploaded with proper MIME.
    const up = await waUploadMedia(phoneId, token, file, mime);
    if (!up.id) {
      // Retry upload once as application/pdf? No — report exact error so we know immediately.
      fileErrors.push(`${file.name || 'file'} (${mime}): ${up.error}`);
      continue;
    }
    const caption = `مرفق طلب: ${fields.brand_name || fields.client_name} (${file.name || 'ملف'})`;
    const sent = await waSendMedia(phoneId, token, to, up.id, file, mime, caption);
    if (sent.ok) {
      ok = true;
      filesSent += 1;
    } else {
      fileErrors.push(`${file.name || 'file'} (${mime}): ${sent.error}`);
    }
  }

  return { ok, textError, filesSent, fileErrors };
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
    const mime = inferMimeType(file);
    const name = file.name || 'file';
    const isImage = (mime === 'image/jpeg' || mime === 'image/png') && !name.toLowerCase().endsWith('.pdf');
    const endpoint = isImage ? 'sendPhoto' : 'sendDocument';
    const fieldName = isImage ? 'photo' : 'document';

    const buf = await file.arrayBuffer();
    const blob = new Blob([buf], { type: mime });
    const fd = new FormData();
    fd.append('chat_id', chatId);
    fd.append(fieldName, blob, name);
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
    if (channel === 'terms_response') {
      const tName = String(formData.get('client_name') || '').trim() || 'عميل';
      const tEmail = String(formData.get('subscriber_email') || '').trim();
      const tPhone = String(formData.get('client_wa') || '').trim() || '-';
      const tDecision = String(formData.get('ad_details') || '').trim() || 'غير محدد';
      if (!tEmail || !tEmail.includes('@')) {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_email' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      const taFields = {
        client_name: tName,
        brand_name: 'الشروط والأحكام',
        client_wa: tPhone,
        service_type: `رد على الشروط والأحكام: ${tDecision}`,
        brand_identity: tDecision,
        transfer_type: '',
        transfer_number: '',
        ad_details: `الاسم: ${tName}\nالبريد الإلكتروني: ${tEmail}\nرقم التليفون: ${tPhone}\nالقرار: ${tDecision}\nالتاريخ: ${new Date().toISOString()}`,
      };
      let ok = false;
      if (env.RESEND_API_KEY && env.OWNER_EMAIL) ok = await sendEmailWithResend(env, taFields, []);
      if (!ok && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ok = await sendToTelegram(env, taFields, []);
      return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 501, headers: { 'Content-Type': 'application/json' } });
    }
    if (channel === 'quick_email') {
      const qName = String(formData.get('client_name') || '').trim() || 'زائر';
      const qEmail = String(formData.get('subscriber_email') || '').trim();
      const qMsg = String(formData.get('ad_details') || '').trim();
      if (!qEmail || !qEmail.includes('@')) {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_email' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      const qeFields = {
        client_name: qName,
        brand_name: 'رسالة سريعة من الموقع',
        client_wa: '-',
        service_type: 'تواصل مباشر عبر الإيميل',
        brand_identity: '-',
        transfer_type: '',
        transfer_number: '',
        ad_details: `الاسم: ${qName}\nالبريد الإلكتروني: ${qEmail}\nالرسالة:\n${qMsg}`,
      };
      let ok = false;
      if (env.RESEND_API_KEY && env.OWNER_EMAIL) ok = await sendEmailWithResend(env, qeFields, []);
      if (!ok && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ok = await sendToTelegram(env, qeFields, []);
      return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 501, headers: { 'Content-Type': 'application/json' } });
    }
    if (channel === 'student_work') {
      const sName = String(formData.get('client_name') || '').trim() || 'طالب';
      const sPhone = String(formData.get('client_wa') || '').trim() || '-';
      const sEmail = String(formData.get('subscriber_email') || '').trim();
      const sCourse = String(formData.get('brand_name') || '').trim() || 'كورسات الجرافيك و AI';
      const sNotes = String(formData.get('ad_details') || '').trim();
      if (!sEmail || !sEmail.includes('@')) {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_email' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      const files = [];
      for (const [, val] of formData.entries()) {
        if (val && typeof val === 'object' && typeof val.arrayBuffer === 'function' && val.size > 0) {
          files.push(val);
        }
      }
      const swFields = {
        client_name: sName,
        brand_name: sCourse,
        client_wa: sPhone,
        service_type: 'تطبيق طالب جديد (كورسات الجرافيك و AI)',
        brand_identity: sCourse,
        transfer_type: '',
        transfer_number: '',
        ad_details: `اسم الطالب: ${sName}\nالبريد الإلكتروني: ${sEmail}\nرقم التليفون: ${sPhone}\nالكورس/الدرس: ${sCourse}${sNotes ? `\nملاحظات/رابط: ${sNotes}` : ''}`,
      };
      let ok = false;
      if (env.RESEND_API_KEY && env.OWNER_EMAIL) ok = await sendEmailWithResend(env, swFields, files);
      if (!ok && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ok = await sendToTelegram(env, swFields, files);
      return new Response(JSON.stringify({ ok, filesCount: files.length }), { status: ok ? 200 : 501, headers: { 'Content-Type': 'application/json' } });
    }
    if (channel === 'course_interest') {
      const subEmail = String(formData.get('subscriber_email') || '').trim();
      const subName = String(formData.get('client_name') || '').trim() || 'مهتم بالكورس';
      if (!subEmail || !subEmail.includes('@')) {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_email' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      const ciFields = {
        client_name: subName,
        brand_name: 'كورسات الجرافيك و AI',
        client_wa: '-',
        service_type: 'تسجيل اهتمام بكورسات الجرافيك و AI',
        brand_identity: '-',
        transfer_type: '',
        transfer_number: '',
        ad_details: `الاسم: ${subName}\nالبريد الإلكتروني: ${subEmail}\nالمصدر: صفحة كورسات الجرافيك و AI`,
      };
      let ok = false;
      if (env.RESEND_API_KEY && env.OWNER_EMAIL) ok = await sendEmailWithResend(env, ciFields, []);
      if (!ok && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ok = await sendToTelegram(env, ciFields, []);
      return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 501, headers: { 'Content-Type': 'application/json' } });
    }
    if (channel === 'subscribe') {
      const subEmail = String(formData.get('subscriber_email') || '').trim();
      if (!subEmail || !subEmail.includes('@')) {
        return new Response(JSON.stringify({ ok: false, reason: 'invalid_email' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      const subFields = {
        client_name: 'مشترك جديد بالبريد الإلكتروني',
        brand_name: 'اشتراك نشرة الموقع',
        client_wa: '-',
        service_type: 'اشتراك بالإيميل',
        brand_identity: '-',
        transfer_type: '',
        transfer_number: '',
        ad_details: `البريد الإلكتروني للمشترك: ${subEmail}`,
      };
      let ok = false;
      if (env.RESEND_API_KEY && env.OWNER_EMAIL) ok = await sendEmailWithResend(env, subFields, []);
      if (!ok && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) ok = await sendToTelegram(env, subFields, []);
      return new Response(JSON.stringify({ ok }), { status: ok ? 200 : 501, headers: { 'Content-Type': 'application/json' } });
    }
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

    if (!fields.client_wa || fields.client_wa.replace(/\D/g, '').length < 9) {
      return new Response(JSON.stringify({ ok: false, reason: 'missing_client_wa' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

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
    let extra = {};

    if (channel === 'email') {
      if (canEmail) sent = await sendEmailWithResend(env, fields, files);
    } else if (channel === 'telegram') {
      if (canTelegram) sent = await sendToTelegram(env, fields, files);
    } else {
      if (canWhatsApp) {
        const waRes = await sendToWhatsApp(env, fields, files);
        sent = waRes.ok;
        extra = { textError: waRes.textError, filesSent: waRes.filesSent, fileTotal: files.length, fileErrors: waRes.fileErrors };
      }
    }

    if (!sent) {
      const reason = (channel === 'whatsapp' && canWhatsApp) ? 'meta_error' : 'not_configured';
      return new Response(JSON.stringify({ ok: false, reason, ...extra }), {
        status: reason === 'meta_error' ? 502 : 501,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true, ...extra }), {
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
    if (url.pathname === '/api/order' && request.method === 'GET') {
      return new Response(JSON.stringify({
        ok: true,
        whatsappConfigured: Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.OWNER_WHATSAPP),
        hasToken: Boolean(env.WHATSAPP_TOKEN),
        hasPhoneId: Boolean(env.WHATSAPP_PHONE_NUMBER_ID),
        hasOwnerWa: Boolean(env.OWNER_WHATSAPP),
        hasEmail: Boolean(env.RESEND_API_KEY && env.OWNER_EMAIL),
        hasTelegram: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        hasKV: Boolean(env.SITE_STATS && typeof env.SITE_STATS.get === 'function'),
        graphVersion: GRAPH_VERSION,
      }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/api/order' && request.method === 'POST') {
      return handleOrderPost(request, env);
    }
    if (url.pathname === '/api/visit' && (request.method === 'POST' || request.method === 'GET')) {
      const BASE = 1000;
      let count = BASE + 1;
      let persistent = false;
      if (env.SITE_STATS && typeof env.SITE_STATS.get === 'function') {
        try {
          const cur = parseInt((await env.SITE_STATS.get('visits')) || '', 10);
          const safeCur = Number.isFinite(cur) && cur >= BASE ? cur : BASE;
          if (request.method === 'POST') {
            count = safeCur + 1;
            await env.SITE_STATS.put('visits', String(count));
          } else {
            count = safeCur > BASE ? safeCur : BASE + 1;
          }
          persistent = true;
        } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true, count, persistent }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/api/rate' && request.method === 'POST') {
      try {
        const body = await request.json();
        const r = Number(body?.rating);
        if (!Number.isInteger(r) || r < 1 || r > 5) {
          return new Response(JSON.stringify({ ok: false, error: 'Invalid rating' }), {
            status: 400, headers: { 'Content-Type': 'application/json' },
          });
        }
        let ratingStats = null;
        if (env.SITE_STATS && typeof env.SITE_STATS.get === 'function') {
          try {
            const raw = await env.SITE_STATS.get('ratings');
            const stats = raw ? JSON.parse(raw) : { total: 0, sum: 0 };
            stats.total = (Number(stats.total) || 0) + 1;
            stats.sum = (Number(stats.sum) || 0) + r;
            await env.SITE_STATS.put('ratings', JSON.stringify(stats));
            ratingStats = {
              total: stats.total,
              average: Number((stats.sum / stats.total).toFixed(2)),
            };
          } catch (_) {}
        }
        const RATE_LABELS = {
          1: '😢 1/5 — زعلان',
          2: '🙁 2/5 — مش عاجبني أوي',
          3: '😐 3/5 — عادي',
          4: '🙂 4/5 — جميل',
          5: '😍 5/5 — فرحان جداً!',
        };
        const rateFields = {
          client_name: 'زائر للموقع',
          brand_name: 'تقييم الموقع بالوجوه',
          client_wa: '-',
          service_type: 'تقييم جديد للموقع',
          brand_identity: '-',
          transfer_type: '',
          transfer_number: '',
          ad_details: `التقييم المُرسَل: ${RATE_LABELS[r] || r + '/5'}\nالتاريخ: ${new Date().toISOString()}`,
        };
        let mailed = false;
        if (env.RESEND_API_KEY && env.OWNER_EMAIL) {
          mailed = await sendEmailWithResend(env, rateFields, []);
        }
        if (!mailed && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
          mailed = await sendToTelegram(env, rateFields, []);
        }
        return new Response(JSON.stringify({ ok: true, rating: r, notified: mailed, ...(ratingStats || {}) }), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (_) {
        return new Response(JSON.stringify({ ok: false }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    if (env.ASSETS) {
      const spaRoutes = new Set(['/home', '/cv', '/works', '/clients', '/pricing', '/terms', '/character-ads', '/courses-graphic-and-ai', '/contact']);
      const cleanPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '').toLowerCase() : url.pathname;
      if (spaRoutes.has(cleanPath)) {
        const indexUrl = new URL('/index.html', url.origin);
        return env.ASSETS.fetch(new Request(indexUrl.toString(), request));
      }
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
