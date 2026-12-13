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
      signature_key TEXT, admin_notes TEXT DEFAULT ''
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
  const from = env.RESEND_FROM || 'Mạng lưới Sky First <noreply@skyfirst.io.vn>';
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
                <div style="margin-bottom:4px;"><span style="color:#64748B;">Mảng quan tâm:</span> ${escHtml(unit || 'Toàn Hệ Sinh Thái Sky First')}</div>
                <div><span style="color:#64748B;">Đầu mối phụ trách:</span> <a href="mailto:${escHtml(deptEmail)}" style="color:#0284C7;text-decoration:none;font-weight:600;">${escHtml(deptEmail)}</a></div>
              </td></tr>
            </table>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F0F9FF;border-left:4px solid #0284C7;border-radius:8px;margin:0 0 18px 0;">
              <tr><td style="padding:14px 16px;font-size:14px;line-height:1.6;color:#0C4A6E;">
                <strong>Thời gian phản hồi tiêu chuẩn:</strong> Bộ phận chuyên trách sẽ phản hồi chi tiết trong vòng <strong>24 đến 48 giờ làm việc</strong> (không bao gồm Thứ 7, Chủ nhật và các ngày nghỉ lễ, Tết theo quy định hiện hành của Mạng lưới Giáo dục và Phát triển Cộng đồng Sky First và pháp luật Việt Nam).
              </td></tr>
            </table>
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
      <strong>Mảng quan tâm:</strong> ${escHtml(unit || '-')}<br/>
      <strong>Thời gian dự kiến:</strong> ${escHtml(timeline || '-')}<br/>
      <strong>Link tài liệu:</strong> ${link ? `<a href="${escHtml(link)}" style="color:#0284C7;">Mở tài liệu trình bày</a>` : 'Không đính kèm'}</p>
      <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:14px;margin:12px 0;">
        <strong>Nội dung trình bày:</strong><br/>${escHtml(note).replace(/\n/g, '<br/>')}
      </div>
      <p style="margin:14px 0 0 0;font-size:13px;color:#475569;">Đăng nhập <strong>/admin</strong> để xem chữ ký tay xác nhận và chuyển sang soạn thảo Hợp đồng / MOU.</p>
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
        note: r.note, link: r.link, adminNotes: r.admin_notes || '',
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
        await env.DB.prepare('UPDATE proposals SET status = ?, admin_notes = ? WHERE id = ?')
          .bind(nextStatus, String(body.adminNotes || ''), id).run();
        if (nextStatus === 'signed') {
          const prop = await env.DB.prepare('SELECT org, topic, unit FROM proposals WHERE id = ?').bind(id).first();
          if (prop) {
            await env.DB.prepare(`INSERT INTO partners (id, proposal_id, org, role_label, unit, visible, approved_at)
              VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET org=excluded.org, role_label=excluded.role_label, unit=excluded.unit, visible=1`)
              .bind('PT-' + id, id, prop.org, prop.topic, prop.unit || 'Toàn Hệ Sinh Thái Sky First', new Date().toISOString()).run();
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env);
    }
    if (url.pathname === '/admin' || url.pathname === '/admin/' || url.pathname.startsWith('/admin/')) {
      const adminReq = new Request(new URL('/admin/index.html', url.origin), request);
      const adminRes = await env.ASSETS.fetch(adminReq);
      return withSecurityHeaders(adminRes);
    }
    let res = await env.ASSETS.fetch(request);
    if (res.status === 404 && !url.pathname.includes('.')) {
      res = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), request));
    }
    return withSecurityHeaders(res);
  }
};
