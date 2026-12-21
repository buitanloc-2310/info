// Cloudflare Pages Functions API Router for info.skyfirst.io.vn & /admin
// Uses env.ADMIN_EMAIL & env.ADMIN_PASSWORD directly (no setup wizard needed)

const NOINDEX_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow, noarchive, nosnippet, noimageindex',
  'Cache-Control': 'no-store'
};

function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NOINDEX_HEADERS, ...extraHeaders }
  });
}

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new',
      org TEXT NOT NULL, person TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL,
      topic TEXT NOT NULL, unit TEXT, timeline TEXT, note TEXT NOT NULL, link TEXT,
      signature_key TEXT, admin_notes TEXT DEFAULT '', public_reply TEXT DEFAULT ''
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS cms_pages (
      page_key TEXT PRIMARY KEY, html TEXT NOT NULL, embed_url TEXT DEFAULT '', updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY, doc_type TEXT NOT NULL, title TEXT NOT NULL, html TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS site_kpis (
      kpi_key TEXT PRIMARY KEY, label TEXT NOT NULL, val TEXT NOT NULL, sort_order INTEGER DEFAULT 0
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS partners (
      id TEXT PRIMARY KEY, proposal_id TEXT, org TEXT NOT NULL, role_label TEXT NOT NULL,
      unit TEXT DEFAULT '', visible INTEGER DEFAULT 1, approved_at TEXT NOT NULL
    )`)
  ]);
  try { await db.prepare("ALTER TABLE proposals ADD COLUMN public_reply TEXT DEFAULT ''").run(); } catch (_) {}
}

async function hmacSign(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

function getSessionSecret(env) {
  return env.SESSION_SECRET || ('sf_sess_' + (env.ADMIN_PASSWORD || '') + '_' + (env.ADMIN_EMAIL || ''));
}

function parseCookies(req) {
  const hdr = req.headers.get('Cookie') || '';
  const out = {};
  hdr.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

async function requireAdmin(req, env) {
  const cookies = parseCookies(req);
  const token = cookies.sf_admin_session;
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = await hmacSign(getSessionSecret(env), payloadB64);
  if (!safeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(atob(payloadB64.replace(/-/g, '+').replace(/_/g, '/')));
    if (!payload || !payload.exp || Date.now() > payload.exp) return null;
    if (!env.ADMIN_EMAIL || !safeEqual(payload.email, env.ADMIN_EMAIL.trim().toLowerCase())) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

async function addAudit(db, actor, action) {
  try {
    await db.prepare('INSERT INTO audit_logs (created_at, actor, action) VALUES (?, ?, ?)')
      .bind(new Date().toISOString(), actor, action).run();
  } catch (_) {}
}

function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function sendResendEmail(env, { to, subject, html, text, replyTo }) {
  if (!env.RESEND_API_KEY || !to) return { sent: false, reason: 'missing_key' };
  const from = env.RESEND_FROM || 'Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First <noreply@skyfirst.io.vn>';
  try {
    const payload = { from, to: Array.isArray(to) ? to : [to], subject, html };
    if (text) payload.text = text;
    if (replyTo) payload.reply_to = replyTo;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.RESEND_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    return { sent: res.ok, status: res.status };
  } catch (err) {
    return { sent: false, reason: String(err) };
  }
}

function routeDeptEmail(topic) {
  const t = String(topic || '').toLowerCase();
  if (t.includes('lớp học') || t.includes('class')) return 'lophoc@skyfirst.io.vn';
  if (t.includes('truyền thông') || t.includes('báo chí') || t.includes('media')) return 'doingoai@skyfirst.io.vn';
  return 'hoptac@skyfirst.io.vn';
}

function base64DataUrlToBytes(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/);
  if (!m) return null;
  const mime = m[1];
  const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
  const bin = atob(m[3]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime, ext, bytes };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  const method = request.method.toUpperCase();

  if (!env.DB) return jsonRes({ error: 'Database binding missing' }, 500);
  await ensureSchema(env.DB);

  // 1. PUBLIC: Load CMS overrides, KPIs & Auto-Approved Partners
  if (path === 'public/cms' && method === 'GET') {
    const [pagesRes, kpisRes, partnersRes] = await Promise.all([
      env.DB.prepare('SELECT page_key, html, embed_url, updated_at FROM cms_pages').all(),
      env.DB.prepare('SELECT kpi_key, label, val FROM site_kpis ORDER BY sort_order ASC').all(),
      env.DB.prepare('SELECT id, proposal_id, org, role_label, unit, approved_at FROM partners WHERE visible = 1 ORDER BY approved_at DESC').all()
    ]);
    const pages = {};
    (pagesRes.results || []).forEach((r) => {
      pages[r.page_key] = { html: r.html, embedUrl: r.embed_url || '', updatedAt: r.updated_at };
    });
    const partners = (partnersRes.results || []).map((p) => ({
      id: p.id, proposalId: p.proposal_id, org: p.org, role: p.role_label, unit: p.unit, approvedAt: p.approved_at, visible: true
    }));
    return jsonRes({ pages, kpis: kpisRes.results || [], partners });
  }

  // 1b. PUBLIC: Lookup Proposal Status by ID + Email (safe fields only)
  if (path === 'proposals/lookup' && method === 'GET') {
    const id = String(url.searchParams.get('id') || '').trim().toUpperCase();
    const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
    if (!id || !email) return jsonRes({ error: 'Thiếu mã hồ sơ hoặc email.' }, 400);
    const row = await env.DB.prepare(
      'SELECT id, created_at, status, org, topic, email, public_reply FROM proposals WHERE UPPER(id) = ? AND LOWER(email) = ?'
    ).bind(id, email).first();
    if (!row) return jsonRes({ error: 'Không tìm thấy hồ sơ.' }, 404);
    return jsonRes({
      id: row.id,
      createdAt: row.created_at,
      status: row.status,
      org: row.org,
      topic: row.topic,
      deptEmail: routeDeptEmail(row.topic),
      publicReply: row.public_reply || ''
    });
  }

  // 2. PUBLIC: Submit Partnership Proposal (with lightweight signature image saved to R2)
  if (path === 'proposals' && method === 'POST') {
    let body;
    try { body = await request.json(); } catch (_) { return jsonRes({ error: 'Invalid JSON' }, 400); }
    const org = String(body.org || '').trim();
    const person = String(body.person || '').trim();
    const email = String(body.email || '').trim();
    const phone = String(body.phone || '').trim();
    const topic = String(body.topic || '').trim();
    const unit = String(body.unit || '').trim();
    const timeline = String(body.timeline || '').trim();
    const note = String(body.note || '').trim();
    const link = String(body.link || '').trim();
    if (!org || !person || !email || !phone || !note) {
      return jsonRes({ error: 'Vui lòng điền đầy đủ các mục bắt buộc.' }, 400);
    }

    const id = 'SF-' + String(Date.now()).slice(-6);
    let sigKey = '';
    if (body.signatureDataUrl && env.BUCKET) {
      const parsed = base64DataUrlToBytes(body.signatureDataUrl);
      if (parsed && parsed.bytes.byteLength <= 512 * 1024) {
        sigKey = `info-signatures/${id}.${parsed.ext}`;
        await env.BUCKET.put(sigKey, parsed.bytes, { httpMetadata: { contentType: parsed.mime } });
      }
    }

    await env.DB.prepare(`INSERT INTO proposals
      (id, created_at, status, org, person, email, phone, topic, unit, timeline, note, link, signature_key, admin_notes)
      VALUES (?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`)
      .bind(id, new Date().toISOString(), org, person, email, phone, topic, unit, timeline, note, link, sigKey).run();
    await addAudit(env.DB, 'Hệ thống', `Tiếp nhận đề xuất mới ${id} từ ${org}`);

    let emailSent = false;
    if (env.RESEND_API_KEY) {
      const deptEmail = routeDeptEmail(topic);
      const partnerHtml = `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Times New Roman',Times,Georgia,serif;color:#0B1D3A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="620" cellspacing="0" cellpadding="0" style="max-width:620px;width:100%;background-color:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E2E8F0;">
        <tr>
          <td style="background-color:#0B1D3A;padding:24px 28px;text-align:left;border-bottom:4px solid #38BDF8;">
            <div style="font-family:Arial,sans-serif;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#38BDF8;font-weight:700;">XÁC NHẬN TỰ ĐỘNG · CỔNG HỒ SƠ ĐỐI TÁC</div>
            <div style="font-size:20px;font-weight:700;color:#FFFFFF;margin-top:6px;">Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First</div>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 28px 20px 28px;font-size:15px;line-height:1.65;color:#1E293B;">
            <p style="margin:0 0 14px 0;">Kính gửi <strong>${escHtml(person)}</strong> (${escHtml(org)}),</p>
            <p style="margin:0 0 18px 0;"><strong>Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First</strong> trân trọng xác nhận đã tiếp nhận thành công đề xuất hợp tác của Quý đơn vị vào hệ thống quản trị nội bộ.</p>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F8FAFC;border:1px solid #CBD5E1;border-radius:12px;margin:0 0 18px 0;">
              <tr><td style="padding:16px 18px;font-family:Arial,sans-serif;font-size:13px;line-height:1.7;color:#0B1D3A;">
                <div style="margin-bottom:4px;"><span style="color:#64748B;">Mã hồ sơ tiếp nhận:</span> <strong style="color:#0284C7;">${escHtml(id)}</strong></div>
                <div style="margin-bottom:4px;"><span style="color:#64748B;">Đơn vị / Tổ chức:</span> <strong>${escHtml(org)}</strong></div>
                <div style="margin-bottom:4px;"><span style="color:#64748B;">Hình thức hợp tác:</span> ${escHtml(topic)}</div>
                <div><span style="color:#64748B;">Đầu mối phụ trách:</span> <a href="mailto:${escHtml(deptEmail)}" style="color:#0284C7;text-decoration:none;font-weight:600;">${escHtml(deptEmail)}</a></div>
              </td></tr>
            </table>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F0F9FF;border-left:4px solid #0284C7;border-radius:8px;margin:0 0 18px 0;">
              <tr><td style="padding:14px 16px;font-size:14px;line-height:1.6;color:#0C4A6E;">
                <strong>Thời gian phản hồi tiêu chuẩn:</strong> Bộ phận chuyên trách sẽ phản hồi chi tiết trong vòng <strong>24 đến 48 giờ làm việc</strong> (không bao gồm Thứ 7, Chủ nhật và các ngày nghỉ lễ, Tết theo quy định hiện hành của Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First và pháp luật Việt Nam).
              </td></tr>
            </table>
            <div style="text-align:center;margin:20px 0;">
              <a href="https://info.skyfirst.io.vn/tra-cuu?id=${encodeURIComponent(id)}" style="display:inline-block;background-color:#0B1D3A;color:#FFFFFF;font-family:Arial,sans-serif;font-size:13px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:10px;">Tra cứu tiến độ hồ sơ trực tuyến →</a>
            </div>
            <p style="margin:0 0 14px 0;font-size:14px;color:#475569;"><em>Lưu ý: Đây là thư xác nhận tự động từ hệ thống (noreply@skyfirst.io.vn). Nếu cần bổ sung thông tin ngay, Quý đơn vị chỉ cần nhấn Trả lời (Reply) thư này để kết nối trực tiếp tới ${escHtml(deptEmail)}.</em></p>
            <p style="margin:18px 0 0 0;">Trân trọng,<br/><strong>Phòng Thư Ký — Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First</strong></p>
          </td>
        </tr>
        <tr>
          <td style="background-color:#F8FAFC;padding:16px 28px;border-top:1px solid #E2E8F0;font-family:Arial,sans-serif;font-size:12px;color:#64748B;text-align:center;">
            Liên hệ chung: lienhe@skyfirst.io.vn · Đường dây nóng &amp; Zalo: 0924 910 210<br/>
            <em>“Sky is not the limit – it’s just the beginning”</em>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
      const partnerText = `Kinh gui ${person} (${org}),\n\nMang luoi Giao duc va Phat trien Cong dong Sky First xac nhan da tiep nhan de xuat hop tac (Ma ho so: ${id}).\nHinh thuc: ${topic}\nDau moi phu trach: ${deptEmail}\nThoi gian phan hoi: 24-48 gio lam viec (khong bao gom Thu 7, Chu nhat va ngay nghi le, Tet).\n\nTran trong,\nPhong Thu Ky - Sky First (lienhe@skyfirst.io.vn | 0924 910 210)`;
      const internalHtml = `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:20px;background-color:#F1F5F9;font-family:Arial,sans-serif;color:#0B1D3A;">
  <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;margin:0 auto;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #E2E8F0;">
    <tr><td style="background:#0284C7;padding:18px 24px;color:#FFFFFF;">
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;opacity:0.9;">THÔNG BÁO NỘI BỘ · /ADMIN</div>
      <div style="font-size:18px;font-weight:700;margin-top:4px;">Đề xuất hợp tác mới (${escHtml(id)})</div>
    </td></tr>
    <tr><td style="padding:22px 24px;font-size:14px;line-height:1.65;color:#1E293B;">
      <p style="margin:0 0 12px 0;"><strong>Đơn vị:</strong> ${escHtml(org)}<br/>
      <strong>Người liên hệ:</strong> ${escHtml(person)}<br/>
      <strong>Email:</strong> ${escHtml(email)} · <strong>SĐT:</strong> ${escHtml(phone)}<br/>
      <strong>Hình thức:</strong> ${escHtml(topic)}<br/>
      <strong>Thời gian dự kiến:</strong> ${escHtml(timeline || '-')}<br/>
      <strong>Link tài liệu:</strong> ${link ? `<a href="${escHtml(link)}" style="color:#0284C7;">Mở tài liệu trình bày</a>` : 'Không đính kèm'}</p>
      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:14px;margin:12px 0;">
        <strong>Nội dung trình bày:</strong><br/>${escHtml(note).replace(/\n/g, '<br/>')}
      </div>
      <p style="margin:14px 0 0 0;font-size:13px;color:#475569;">Đăng nhập <strong>/admin</strong> để xem chữ ký tay xác nhận và chuyển sang soạn thảo Thỏa thuận / MOU.</p>
    </td></tr>
  </table>
</body>
</html>`;
      const [r1] = await Promise.all([
        sendResendEmail(env, {
          to: email,
          subject: `[Sky First] Xác nhận tiếp nhận đề xuất hợp tác (${id})`,
          html: partnerHtml,
          text: partnerText,
          replyTo: deptEmail
        }),
        sendResendEmail(env, {
          to: deptEmail,
          subject: `[Hồ sơ mới ${id}] ${org} — ${topic}`,
          html: internalHtml,
          replyTo: email
        })
      ]);
      emailSent = Boolean(r1 && r1.sent);
    }

    return jsonRes({ ok: true, id, emailSent }, 201);
  }

  // 3. ADMIN AUTH: Login directly against env.ADMIN_EMAIL & env.ADMIN_PASSWORD
  if (path === 'admin/login' && method === 'POST') {
    if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) {
      return jsonRes({ error: 'Chưa cấu hình biến môi trường ADMIN_EMAIL / ADMIN_PASSWORD.' }, 500);
    }
    let body;
    try { body = await request.json(); } catch (_) { return jsonRes({ error: 'Invalid JSON' }, 400); }
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const okEmail = safeEqual(email, env.ADMIN_EMAIL.trim().toLowerCase());
    const okPass = safeEqual(password, env.ADMIN_PASSWORD);
    if (!okEmail || !okPass) {
      return jsonRes({ error: 'Email hoặc mật khẩu quản trị không chính xác.' }, 401);
    }

    const payload = { email, exp: Date.now() + 7 * 24 * 3600 * 1000 };
    const payloadB64 = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const sig = await hmacSign(getSessionSecret(env), payloadB64);
    const cookie = `sf_admin_session=${encodeURIComponent(payloadB64 + '.' + sig)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=604800`;
    await addAudit(env.DB, email, 'Đăng nhập hệ thống quản trị /admin');
    return jsonRes({ ok: true, email }, 200, { 'Set-Cookie': cookie });
  }

  if (path === 'admin/logout' && method === 'POST') {
    return jsonRes({ ok: true }, 200, {
      'Set-Cookie': 'sf_admin_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'
    });
  }

  if (path === 'admin/me' && method === 'GET') {
    const sess = await requireAdmin(request, env);
    if (!sess) return jsonRes({ authenticated: false }, 401);
    return jsonRes({ authenticated: true, email: sess.email });
  }

  // All remaining /api/admin/* endpoints require valid session
  if (path.startsWith('admin/')) {
    const sess = await requireAdmin(request, env);
    if (!sess) return jsonRes({ error: 'Unauthorized' }, 401);

    // GET /api/admin/bootstrap
    if (path === 'admin/bootstrap' && method === 'GET') {
      const [props, pages, docs, kpis, logs] = await Promise.all([
        env.DB.prepare('SELECT * FROM proposals ORDER BY created_at DESC LIMIT 200').all(),
        env.DB.prepare('SELECT * FROM cms_pages').all(),
        env.DB.prepare('SELECT * FROM documents ORDER BY updated_at DESC').all(),
        env.DB.prepare('SELECT kpi_key, label, val FROM site_kpis ORDER BY sort_order ASC').all(),
        env.DB.prepare('SELECT created_at, actor, action FROM audit_logs ORDER BY id DESC LIMIT 40').all()
      ]);
      const cmsOverrides = {};
      (pages.results || []).forEach((r) => {
        cmsOverrides[r.page_key] = { html: r.html, embedUrl: r.embed_url || '', updatedAt: r.updated_at };
      });
      const proposals = (props.results || []).map((r) => ({
        id: r.id, createdAt: r.created_at, status: r.status, org: r.org, person: r.person,
        email: r.email, phone: r.phone, topic: r.topic, unit: r.unit, timeline: r.timeline,
        note: r.note, link: r.link, adminNotes: r.admin_notes || '', publicReply: r.public_reply || '',
        signatureDataUrl: r.signature_key ? ('/api/admin/signature/' + encodeURIComponent(r.signature_key)) : ''
      }));
      const documents = (docs.results || []).map((d) => ({
        id: d.id, type: d.doc_type, title: d.title, html: d.html, updatedAt: d.updated_at
      }));
      return jsonRes({ proposals, cmsOverrides, documents, kpis: kpis.results || [], auditLogs: logs.results || [] });
    }

    // GET /api/admin/signature/:key
    if (path.startsWith('admin/signature/') && method === 'GET') {
      const key = decodeURIComponent(path.slice('admin/signature/'.length));
      if (!env.BUCKET || !key.startsWith('info-signatures/')) return new Response('Not Found', { status: 404 });
      const obj = await env.BUCKET.get(key);
      if (!obj) return new Response('Not Found', { status: 404 });
      return new Response(obj.body, {
        headers: { 'Content-Type': obj.httpMetadata?.contentType || 'image/png', ...NOINDEX_HEADERS }
      });
    }

    // PATCH / DELETE /api/admin/proposals/:id
    if (path.startsWith('admin/proposals/')) {
      const id = decodeURIComponent(path.slice('admin/proposals/'.length));
      if (method === 'PATCH') {
        const body = await request.json();
        const nextStatus = String(body.status || 'new');
        await env.DB.prepare('UPDATE proposals SET status = ?, admin_notes = ?, public_reply = ? WHERE id = ?')
          .bind(nextStatus, String(body.adminNotes || ''), String(body.publicReply || ''), id).run();
        if (nextStatus === 'signed') {
          const prop = await env.DB.prepare('SELECT org, topic, unit FROM proposals WHERE id = ?').bind(id).first();
          if (prop) {
            await env.DB.prepare(`INSERT INTO partners (id, proposal_id, org, role_label, unit, visible, approved_at)
              VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET org=excluded.org, role_label=excluded.role_label, unit=excluded.unit, visible=1`)
              .bind('PT-' + id, id, prop.org, prop.topic, prop.unit || 'Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First', new Date().toISOString()).run();
            await addAudit(env.DB, sess.email, `Duyệt ký kết & tự động công bố đối tác: ${prop.org}`);
          }
        } else {
          await addAudit(env.DB, sess.email, `Cập nhật hồ sơ ${id}`);
        }
        return jsonRes({ ok: true });
      }
      if (method === 'DELETE') {
        const row = await env.DB.prepare('SELECT signature_key FROM proposals WHERE id = ?').bind(id).first();
        if (row && row.signature_key && env.BUCKET) {
          await env.BUCKET.delete(row.signature_key);
        }
        await env.DB.prepare('DELETE FROM proposals WHERE id = ?').bind(id).run();
        await addAudit(env.DB, sess.email, `Xóa vĩnh viễn hồ sơ ${id}`);
        return jsonRes({ ok: true });
      }
    }

    // PUT / DELETE /api/admin/cms/:pageKey
    if (path.startsWith('admin/cms/')) {
      const pageKey = decodeURIComponent(path.slice('admin/cms/'.length));
      if (method === 'PUT') {
        const body = await request.json();
        await env.DB.prepare(`INSERT INTO cms_pages (page_key, html, embed_url, updated_at)
          VALUES (?, ?, ?, ?) ON CONFLICT(page_key) DO UPDATE SET html=excluded.html, embed_url=excluded.embed_url, updated_at=excluded.updated_at`)
          .bind(pageKey, String(body.html || ''), String(body.embedUrl || ''), new Date().toISOString()).run();
        await addAudit(env.DB, sess.email, `Xuất bản nội dung CMS trang ${pageKey}`);
        return jsonRes({ ok: true });
      }
      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM cms_pages WHERE page_key = ?').bind(pageKey).run();
        await addAudit(env.DB, sess.email, `Khôi phục bản gốc trang ${pageKey}`);
        return jsonRes({ ok: true });
      }
    }

    // PUT / DELETE /api/admin/docs/:id
    if (path.startsWith('admin/docs/')) {
      const id = decodeURIComponent(path.slice('admin/docs/'.length));
      if (method === 'PUT') {
        const body = await request.json();
        await env.DB.prepare(`INSERT INTO documents (id, doc_type, title, html, updated_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET doc_type=excluded.doc_type, title=excluded.title, html=excluded.html, updated_at=excluded.updated_at`)
          .bind(id, String(body.type || 'Hồ sơ năng lực'), String(body.title || ''), String(body.html || ''), String(body.updatedAt || '')).run();
        await addAudit(env.DB, sess.email, `Lưu văn bản ${id}`);
        return jsonRes({ ok: true });
      }
      if (method === 'DELETE') {
        await env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(id).run();
        await addAudit(env.DB, sess.email, `Xóa văn bản ${id}`);
        return jsonRes({ ok: true });
      }
    }

    // POST /api/admin/reply-email (Send reply to partner via RESEND_API_KEY)
    if (path === 'admin/reply-email' && method === 'POST') {
      const body = await request.json();
      const to = String(body.to || '').trim();
      const subject = String(body.subject || '').trim();
      const html = String(body.html || '').trim();
      if (!to || !subject || !html) return jsonRes({ error: 'Thiếu thông tin người nhận, tiêu đề hoặc nội dung.' }, 400);
      const result = await sendResendEmail(env, { to, subject, html, replyTo: 'lienhe@skyfirst.io.vn' });
      if (!result.sent) return jsonRes({ error: 'Không gửi được email (kiểm tra RESEND_API_KEY).' }, 502);
      await addAudit(env.DB, sess.email, `Gửi email phản hồi tới ${to}`);
      return jsonRes({ ok: true });
    }

    // PUT /api/admin/kpis
    if (path === 'admin/kpis' && method === 'PUT') {
      const body = await request.json();
      const list = Array.isArray(body.kpis) ? body.kpis : [];
      const stmts = list.map((k, idx) =>
        env.DB.prepare(`INSERT INTO site_kpis (kpi_key, label, val, sort_order) VALUES (?, ?, ?, ?)
          ON CONFLICT(kpi_key) DO UPDATE SET label=excluded.label, val=excluded.val, sort_order=excluded.sort_order`)
          .bind(String(k.key), String(k.label), String(k.val), idx)
      );
      if (stmts.length) await env.DB.batch(stmts);
      await addAudit(env.DB, sess.email, 'Cập nhật 8 chỉ số KPI công khai');
      return jsonRes({ ok: true });
    }
  }

  return jsonRes({ error: 'Not Found' }, 404);
}

function withSecurityHeaders(res) {
  const headers = new Headers(res.headers);
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const ERROR_LOGO_URI = "data:image/webp;base64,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";

const VALID_PUBLIC_ROUTES = new Set([
  '',
  'ho-so-nang-luc',
  'ho-so-hoat-dong',
  'thoa-thuan-tai-tro',
  'bien-ban-mou',
  'quy-che-phap-ly',
  'bao-tro-phap-ly',
  'he-sinh-thai',
  'thuong-hieu',
  'hop-tac',
  'tra-cuu',
  'bao-cao-tac-dong',
  'chinh-sach-bao-mat',
  'chinh-sach-xu-ly-du-lieu-ca-nhan',
  'dieu-khoan-su-dung'
]);

function renderErrorPage(status, badge, title, subtitle) {
  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow, noarchive, nosnippet, noimageindex" />
  <title>${status} — ${title} | Sky First</title>
  <link rel="icon" type="image/webp" href="${ERROR_LOGO_URI}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      font-family: 'Be Vietnam Pro', system-ui, sans-serif;
      background: radial-gradient(circle at 18% 20%, rgba(56,189,248,0.16), transparent 45%),
                  radial-gradient(circle at 82% 80%, rgba(2,132,199,0.12), transparent 45%),
                  #F8FAFC;
      color: #0B1D3A;
    }
    .card {
      width: 100%;
      max-width: 560px;
      background: rgba(255,255,255,0.96);
      border: 1px solid rgba(15,23,42,0.08);
      border-radius: 28px;
      padding: 40px 32px;
      text-align: center;
      box-shadow: 0 24px 60px -24px rgba(11,29,58,0.18);
    }
    .logo { height: 46px; width: auto; margin-bottom: 18px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 14px;
      border-radius: 999px;
      background: #F0F9FF;
      border: 1px solid #BAE6FD;
      color: #0369A1;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 14px;
    }
    .code {
      font-family: 'Times New Roman', Times, serif;
      font-size: 76px;
      font-weight: 700;
      line-height: 1;
      background: linear-gradient(135deg, #0B1D3A 0%, #0284C7 55%, #38BDF8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      margin-bottom: 12px;
    }
    h1 {
      font-family: 'Times New Roman', Times, serif;
      font-size: 26px;
      font-weight: 700;
      color: #0B1D3A;
      margin-bottom: 10px;
    }
    p {
      font-size: 14px;
      line-height: 1.65;
      color: #475569;
      margin-bottom: 26px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 10px;
      margin-bottom: 24px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 11px 20px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      transition: all 0.15s ease;
    }
    .btn-primary {
      background: #0B1D3A;
      color: #FFFFFF;
    }
    .btn-primary:hover { background: #0284C7; }
    .btn-secondary {
      background: #F0F9FF;
      color: #0369A1;
      border: 1px solid #BAE6FD;
    }
    .btn-secondary:hover { background: #E0F2FE; }
    .foot {
      padding-top: 18px;
      border-top: 1px solid #E2E8F0;
      font-size: 12px;
      color: #64748B;
      line-height: 1.6;
    }
    .foot a { color: #0284C7; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <main class="card">
    <img src="${ERROR_LOGO_URI}" alt="Sky First" class="logo" />
    <div><span class="badge">${badge}</span></div>
    <div class="code">${status}</div>
    <h1>${title}</h1>
    <p>${subtitle}</p>
    <div class="actions">
      <a href="/" class="btn btn-primary">← Về Trang Chủ</a>
      <a href="/ho-so-nang-luc" class="btn btn-secondary">Hồ Sơ Năng Lực</a>
      <a href="/hop-tac" class="btn btn-secondary">Liên Hệ Hợp Tác</a>
    </div>
    <div class="foot">
      <strong>Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First</strong><br />
      Phòng Thư Ký: <a href="mailto:lienhe@skyfirst.io.vn">lienhe@skyfirst.io.vn</a> · Đường dây nóng: <a href="tel:+84924910210">0924 910 210</a>
    </div>
  </main>
</body>
</html>`;
  return withSecurityHeaders(new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  }));
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (pathname.startsWith('/api/')) {
        return await handleApi(request, env);
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return renderErrorPage(
          405,
          'Phương thức không được hỗ trợ',
          'Yêu cầu không hợp lệ',
          'Đường dẫn này chỉ hỗ trợ phương thức truy cập tiêu chuẩn (GET). Vui lòng quay lại trang chủ.'
        );
      }

      if (pathname === '/robots.txt') {
        const r = await env.ASSETS.fetch(new Request(new URL('/robots.txt', url.origin)));
        return withSecurityHeaders(r);
      }

      // Admin portal: serve /admin-panel.html directly with 200 OK (ZERO 308 redirect loop!)
      if (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin/index.html') {
        const adminRes = await env.ASSETS.fetch(new Request(new URL('/admin-panel.html', url.origin)));
        if (adminRes.status === 200) return withSecurityHeaders(adminRes);
        return renderErrorPage(503, 'Đang bảo trì quản trị', 'Không thể tải cổng quản trị', 'Hệ thống đang cập nhật tài nguyên. Vui lòng tải lại sau ít phút.');
      }

      // Block direct access to internal/forbidden paths with branded 403 page
      if (pathname.startsWith('/.env') || pathname.startsWith('/wrangler') || pathname.startsWith('/schema') || pathname === '/admin-panel.html') {
        return renderErrorPage(
          403,
          'Khu vực hạn chế truy cập',
          'Bạn không có quyền truy cập trang này',
          'Tài nguyên này thuộc phạm vi bảo vệ nội bộ của Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First.'
        );
      }

      // Valid public portal routes -> serve /index.html directly with 200 OK (ZERO redirect!)
      const cleanRoute = pathname.replace(/^\/+|\/+$/g, '');
      if (VALID_PUBLIC_ROUTES.has(cleanRoute)) {
        const pubRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin)));
        if (pubRes.status === 200) return withSecurityHeaders(pubRes);
      }

      // Fallback static asset check (if any other static file exists)
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 200) {
        return withSecurityHeaders(assetRes);
      }

      // Branded 404 Not Found page
      return renderErrorPage(
        404,
        'Không tìm thấy trang',
        'Đường dẫn này không tồn tại',
        'Tài liệu hoặc đường dẫn Quý vị vừa truy cập có thể đã thay đổi hoặc không có trong Cổng hồ sơ chính thức của Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First.'
      );
    } catch (_) {
      return renderErrorPage(
        500,
        'Sự cố hệ thống tạm thời',
        'Đã xảy ra lỗi xử lý máy chủ',
        'Hệ thống vừa gặp gián đoạn ngoài ý muốn. Quý vị vui lòng tải lại trang hoặc liên hệ Phòng Thư Ký để được hỗ trợ ngay.'
      );
    }
  }
};
