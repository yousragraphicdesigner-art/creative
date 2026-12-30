# موقع يسرى أبو السعود — Yousra Graphic Designer (GitHub و Cloudflare Workers)

## محتويات المجلد
- `index.html`: الموقع كاملًا (كل الصور والأيقونات مدمجة داخله بدون أي روابط مكسورة).
- `functions/api/order.js`: دالة **Cloudflare Pages Function** لإرسال الطلبات بالملفات المرفقة (الإيميل + واتساب) وإرسال وصل تلقائي في الخلفية لرقم العميل.
- `_headers`: إعدادات أمان أساسية لـ Cloudflare Pages.

## خطوات الرفع على GitHub ثم Cloudflare Pages
1. أنشئي Repository جديد على **GitHub** وارفعي فيه الملفات الثلاثة كما هي (مع مجلد `functions/api/order.js`).
2. افتحي **Cloudflare Dashboard** ← **Workers & Pages** ← **Create** ← **Pages** ← **Connect to Git**.
3. اختاري الـ Repository:
   - **Framework preset:** `None`
   - **Build command:** اتركيه فارغًا
   - **Build output directory:** `/`
4. اضغطي **Save and Deploy**.

## تفعيل الإرسال التلقائي مع المرفقات (Environment Variables)
داخل Cloudflare Pages ← **Settings** ← **Environment variables** أضيفي المتغيرات التالية:

### 1) لإرسال الإيميل مع المرفقات الحقيقية (عبر Resend — مجاني):
- `RESEND_API_KEY`: مفتاح API من حسابك على [resend.com](https://resend.com)
- `RESEND_FROM_EMAIL`: بريد الإرسال الموثق (أو `onboarding@resend.dev` للتجربة)
- `OWNER_EMAIL`: بريدك الإلكتروني لاستقبال الطلبات

### 2) لإرسال واتساب بالمرفقات + وصل تلقائي من رقمك لرقم العميل (Meta WhatsApp Cloud API):
- `WHATSAPP_TOKEN`: التوكن الدائم من تطبيق Meta Developers
- `WHATSAPP_PHONE_NUMBER_ID`: معرف رقم الهاتف (Phone Number ID)
- `OWNER_WHATSAPP`: رقمك بالصيغة الدولية (مثال: `201118161482`)

> **ملاحظة:** الموقع يعمل فورًا بعد الرفع على Cloudflare حتى قبل إضافة المفاتيح (يستخدم التحويل المباشر لواتساب وGmail تلقائيًا كـ fallback)، وبمجرد إضافة المفاتيح يتحول الإرسال تلقائيًا إلى الخلفية مع إرفاق الصور وملفات الـ PDF كاملة.
