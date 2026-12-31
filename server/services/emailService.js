const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { encryptSecret, decryptSecret } = require('../utils/cryptoHelper');

const DEFAULT_IMAP_ALLOWED_SENDERS =
    'bancolombia.com.co,notificacionesbancolombia.com,nequi.com.co,nequi.com,daviplata.com,davivienda.com,bancodebogota.com.co,bbva.com.co,scotiabankcolpatria.com,bancoagrario.gov.co,bre-b.com.co';

const ALLOWED_SMTP_PORTS = new Set([25, 465, 587, 2525]);
const ALLOWED_IMAP_PORTS = new Set([993, 143]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const REJECT_OR_DEBIT_RE =
    /\b(rechazad[oa]|fallid[oa]|no\s+aprobad[oa]|declinad[oa]|reversad[oa]|anulad[oa]|compraste|pagaste|pago\s+realizado|enviaste|retiro|retiraste|debito|débito|transferencia\s+enviada|intento\s+de\s+pago)\b/i;
const INCOMING_CREDIT_RE =
    /\b(recibiste|te\s+envi[oó]|te\s+transfiri[oó]|abono|abono\s+a\s+tu|consignaci[oó]n|transferencia\s+recibida|pago\s+recibido|acreditad[oa]|ingreso\s+de\s+dinero|te\s+pagaron|has\s+recibido)\b/i;

function makeDbHelpers(db) {
    const getAsync = (sql, params = []) =>
        new Promise((resolve, reject) => db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row))));
    const runAsync = (sql, params = []) =>
        new Promise((resolve, reject) => db.run(sql, params, function (err) { err ? reject(err) : resolve(this); }));
    const execAsync = (sql) =>
        new Promise((resolve, reject) => db.exec(sql, (err) => (err ? reject(err) : resolve())));
    return { getAsync, runAsync, execAsync };
}

function isValidEmail(raw) {
    const s = String(raw || '').trim();
    return s.length >= 5 && s.length <= 160 && EMAIL_RE.test(s);
}

function escapeHtml(raw) {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function isPrivateOrLoopbackIp(addr) {
    const ip = String(addr || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!ip) return true;
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '::') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
    if (ip.startsWith('::ffff:')) return isPrivateOrLoopbackIp(ip.slice(7));
    if (net.isIP(ip) !== 4) return false;
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

async function validateHostPortSafe(hostRaw, portRaw, allowedPorts, label) {
    const host = String(hostRaw || '').trim();
    const port = Math.round(Number(portRaw) || 0);
    if (!host || host.length > 180) return { ok: false, error: `Servidor ${label} requerido.` };
    if (!allowedPorts.has(port)) return { ok: false, error: `Puerto ${label} no permitido.` };
    const lower = host.toLowerCase();
    if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.localhost')) {
        return { ok: false, error: `Servidor ${label} interno o restringido.` };
    }
    if (net.isIP(lower) && isPrivateOrLoopbackIp(lower)) {
        return { ok: false, error: `Dirección IP ${label} privada no permitida.` };
    }
    if (process.env.NODE_ENV === 'production') {
        try {
            const resolved = await dns.lookup(host, { all: true });
            if (!resolved.length || resolved.some((r) => isPrivateOrLoopbackIp(r.address))) {
                return { ok: false, error: `El servidor ${label} resuelve a una red privada no permitida.` };
            }
        } catch {
            return { ok: false, error: `No se pudo resolver el servidor ${label} "${host}".` };
        }
    }
    return { ok: true, host, port };
}

function createEmailService(db) {
    const { getAsync, runAsync, execAsync } = makeDbHelpers(db);
    let tablesReady = false;

    async function ensureTables() {
        if (tablesReady) return;
        await execAsync(`
            CREATE TABLE IF NOT EXISTS email_settings (
                id TEXT PRIMARY KEY DEFAULT 'default',
                enabled INTEGER NOT NULL DEFAULT 0,
                provider TEXT NOT NULL DEFAULT 'smtp',
                smtp_host TEXT NOT NULL DEFAULT 'smtp.gmail.com',
                smtp_port INTEGER NOT NULL DEFAULT 465,
                smtp_secure INTEGER NOT NULL DEFAULT 1,
                smtp_user TEXT NOT NULL DEFAULT '',
                smtp_pass_enc TEXT,
                resend_api_key_enc TEXT,
                from_name TEXT NOT NULL DEFAULT '',
                from_email TEXT NOT NULL DEFAULT '',
                reply_to TEXT NOT NULL DEFAULT '',
                imap_enabled INTEGER NOT NULL DEFAULT 0,
                imap_host TEXT NOT NULL DEFAULT 'imap.gmail.com',
                imap_port INTEGER NOT NULL DEFAULT 993,
                imap_secure INTEGER NOT NULL DEFAULT 1,
                imap_use_smtp_creds INTEGER NOT NULL DEFAULT 1,
                imap_user TEXT NOT NULL DEFAULT '',
                imap_pass_enc TEXT,
                imap_allowed_senders TEXT NOT NULL DEFAULT '${DEFAULT_IMAP_ALLOWED_SENDERS}',
                imap_lookback_hours INTEGER NOT NULL DEFAULT 72,
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS verified_payment_emails (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email_fingerprint TEXT NOT NULL UNIQUE,
                reference_ref TEXT NOT NULL DEFAULT '',
                sender_domain TEXT NOT NULL DEFAULT '',
                reference_code TEXT NOT NULL DEFAULT '',
                amount_cop INTEGER NOT NULL DEFAULT 0,
                email_date TEXT NOT NULL DEFAULT '',
                verified_at INTEGER NOT NULL DEFAULT 0
            );
        `);
        tablesReady = true;
    }

    async function ensureRow() {
        await ensureTables();
        let row = await getAsync(`SELECT * FROM email_settings WHERE id = 'default'`);
        if (!row) {
            await runAsync(`INSERT INTO email_settings (id, from_name, updated_at) VALUES ('default', ?, ?)`, ['DigiRest', Date.now()]);
            row = await getAsync(`SELECT * FROM email_settings WHERE id = 'default'`);
        }
        return row;
    }

    async function getSanitized() {
        const row = await ensureRow();
        const hasSmtpPass = Boolean(decryptSecret(row.smtp_pass_enc) || process.env.SMTP_PASS);
        const hasResendApiKey = Boolean(decryptSecret(row.resend_api_key_enc) || process.env.RESEND_API_KEY);
        const hasImapPass = Boolean(decryptSecret(row.imap_pass_enc) || (row.imap_use_smtp_creds !== 0 && hasSmtpPass));
        return {
            enabled: Boolean(row.enabled),
            provider: row.provider === 'resend' ? 'resend' : 'smtp',
            smtpHost: row.smtp_host || 'smtp.gmail.com',
            smtpPort: Number(row.smtp_port) || 465,
            smtpSecure: row.smtp_secure !== 0,
            smtpUser: row.smtp_user || '',
            hasSmtpPass,
            hasResendApiKey,
            fromName: row.from_name || '',
            fromEmail: row.from_email || '',
            replyTo: row.reply_to || '',
            imapEnabled: Boolean(row.imap_enabled),
            imapHost: row.imap_host || 'imap.gmail.com',
            imapPort: Number(row.imap_port) || 993,
            imapSecure: row.imap_secure !== 0,
            imapUseSmtpCreds: row.imap_use_smtp_creds !== 0,
            imapUser: row.imap_user || '',
            hasImapPass,
            imapAllowedSenders: row.imap_allowed_senders || DEFAULT_IMAP_ALLOWED_SENDERS,
            imapLookbackHours: Math.max(6, Math.min(336, Number(row.imap_lookback_hours) || 72)),
            updatedAt: row.updated_at,
        };
    }

    async function save(input = {}) {
        const cur = await ensureRow();
        const provider = input.provider === 'resend' ? 'resend' : input.provider === 'smtp' ? 'smtp' : cur.provider;
        const smtpPort = ALLOWED_SMTP_PORTS.has(Math.round(Number(input.smtpPort))) ? Math.round(Number(input.smtpPort)) : cur.smtp_port || 465;
        const imapPort = ALLOWED_IMAP_PORTS.has(Math.round(Number(input.imapPort))) ? Math.round(Number(input.imapPort)) : cur.imap_port || 993;
        const updateSecret = (rawVal, curEnc, stripSpaces = false) => {
            if (typeof rawVal !== 'string') return curEnc;
            const t = rawVal.trim();
            if (t === '__CLEAR__') return null;
            if (!t || t === '••••••••') return curEnc;
            return encryptSecret(stripSpaces ? t.replace(/\s+/g, '') : t);
        };
        const allowedSenders =
            typeof input.imapAllowedSenders === 'string'
                ? input.imapAllowedSenders
                      .split(/[,\n;]+/)
                      .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
                      .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
                      .slice(0, 40)
                      .join(',') || DEFAULT_IMAP_ALLOWED_SENDERS
                : cur.imap_allowed_senders || DEFAULT_IMAP_ALLOWED_SENDERS;

        await runAsync(
            `UPDATE email_settings SET
                enabled = ?, provider = ?, smtp_host = ?, smtp_port = ?, smtp_secure = ?,
                smtp_user = ?, smtp_pass_enc = ?, resend_api_key_enc = ?,
                from_name = ?, from_email = ?, reply_to = ?,
                imap_enabled = ?, imap_host = ?, imap_port = ?, imap_secure = ?, imap_use_smtp_creds = ?,
                imap_user = ?, imap_pass_enc = ?, imap_allowed_senders = ?, imap_lookback_hours = ?,
                updated_at = ?
             WHERE id = 'default'`,
            [
                typeof input.enabled === 'boolean' ? (input.enabled ? 1 : 0) : cur.enabled,
                provider,
                typeof input.smtpHost === 'string' ? input.smtpHost.trim().slice(0, 180) || 'smtp.gmail.com' : cur.smtp_host,
                smtpPort,
                typeof input.smtpSecure === 'boolean' ? (input.smtpSecure ? 1 : 0) : smtpPort === 465 ? 1 : 0,
                typeof input.smtpUser === 'string' ? input.smtpUser.trim().slice(0, 160) : cur.smtp_user,
                updateSecret(input.smtpPass, cur.smtp_pass_enc, true),
                updateSecret(input.resendApiKey, cur.resend_api_key_enc, false),
                typeof input.fromName === 'string' ? input.fromName.trim().slice(0, 100) : cur.from_name,
                typeof input.fromEmail === 'string' ? input.fromEmail.trim().slice(0, 160) : cur.from_email,
                typeof input.replyTo === 'string' ? input.replyTo.trim().slice(0, 160) : cur.reply_to,
                typeof input.imapEnabled === 'boolean' ? (input.imapEnabled ? 1 : 0) : cur.imap_enabled,
                typeof input.imapHost === 'string' ? input.imapHost.trim().slice(0, 180) || 'imap.gmail.com' : cur.imap_host,
                imapPort,
                typeof input.imapSecure === 'boolean' ? (input.imapSecure ? 1 : 0) : imapPort === 993 ? 1 : 0,
                typeof input.imapUseSmtpCreds === 'boolean' ? (input.imapUseSmtpCreds ? 1 : 0) : cur.imap_use_smtp_creds,
                typeof input.imapUser === 'string' ? input.imapUser.trim().slice(0, 160) : cur.imap_user,
                updateSecret(input.imapPass, cur.imap_pass_enc, true),
                allowedSenders,
                input.imapLookbackHours !== undefined ? Math.max(6, Math.min(336, Math.round(Number(input.imapLookbackHours) || 72))) : cur.imap_lookback_hours || 72,
                Date.now(),
            ]
        );
        return getSanitized();
    }

    function buildHtml({ title, badge, intro, details }) {
        const rows = (details || [])
            .map((d, i) => `<tr><td style="padding:9px 12px;font-size:12px;color:#64748b;background:${i % 2 === 0 ? '#f8fafc' : '#fff'};font-weight:600;width:38%;">${escapeHtml(d.label)}</td><td style="padding:9px 12px;font-size:13px;color:#0f172a;background:${i % 2 === 0 ? '#f8fafc' : '#fff'};font-weight:600;">${escapeHtml(d.value)}</td></tr>`)
            .join('');
        return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"></head><body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;"><table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;"><tr><td style="background:#0f172a;padding:20px 24px;color:#fff;"><div style="font-size:12px;opacity:.9;text-transform:uppercase;font-weight:600;">DigiRest</div><div style="font-size:20px;font-weight:700;margin-top:4px;">${escapeHtml(title)}</div>${badge ? `<div style="display:inline-block;margin-top:8px;padding:3px 10px;border-radius:999px;background:rgba(255,255,255,.2);font-size:11px;font-weight:600;">${escapeHtml(badge)}</div>` : ''}</td></tr><tr><td style="padding:22px 24px;"><p style="margin:0 0 14px;font-size:13.5px;color:#334155;line-height:1.55;white-space:pre-line;">${escapeHtml(intro)}</p>${rows ? `<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;border-collapse:separate;">${rows}</table>` : ''}</td></tr></table></body></html>`;
    }

    async function sendEmail({ to, subject, html, text, override = {} }) {
        const cleanTo = String(to || '').trim();
        if (!isValidEmail(cleanTo)) return { ok: false, error: 'Correo destinatario inválido.' };
        const row = await ensureRow();
        const eff = { ...row, ...override };
        const fromName = String(eff.from_name || 'DigiRest').replace(/[\r\n"]/g, '').trim().slice(0, 80) || 'DigiRest';
        const fromEmail = String(eff.from_email || eff.smtp_user || process.env.SMTP_FROM || process.env.SMTP_USER || '').trim();
        const replyTo = isValidEmail(eff.reply_to) ? String(eff.reply_to).trim() : undefined;
        const cleanSubj = String(subject || 'Notificación').replace(/[\r\n]+/g, ' ').trim().slice(0, 180);
        if (!isValidEmail(fromEmail)) return { ok: false, error: 'Configura un correo remitente válido (From).' };
        const formatted = `"${fromName}" <${fromEmail}>`;

        if (eff.provider === 'resend') {
            const apiKey = String(eff.resendApiKeyRaw || decryptSecret(eff.resend_api_key_enc) || process.env.RESEND_API_KEY || '').trim();
            if (!apiKey) return { ok: false, error: 'Falta la API Key de Resend.' };
            try {
                const res = await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    redirect: 'manual',
                    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ from: formatted, to: [cleanTo], subject: cleanSubj, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
                    signal: AbortSignal.timeout(12000),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) return { ok: false, error: data?.message || `Resend HTTP ${res.status}` };
                return { ok: true, messageId: data?.id ? String(data.id) : undefined };
            } catch (err) {
                return { ok: false, error: err?.message || 'Error conectando con Resend.' };
            }
        }

        const hostCheck = await validateHostPortSafe(String(eff.smtp_host || process.env.SMTP_HOST || ''), Number(eff.smtp_port || process.env.SMTP_PORT || 465), ALLOWED_SMTP_PORTS, 'SMTP');
        if (!hostCheck.ok) return hostCheck;
        const user = String(eff.smtp_user || process.env.SMTP_USER || '').trim();
        const pass = String(eff.smtpPassRaw ?? (decryptSecret(eff.smtp_pass_enc) || process.env.SMTP_PASS || '')).trim().replace(/\s+/g, '');
        if (!user || !pass) return { ok: false, error: 'Falta usuario o contraseña de aplicación SMTP.' };

        try {
            const nodemailer = require('nodemailer');
            const transporter = nodemailer.createTransport({
                host: hostCheck.host,
                port: hostCheck.port,
                secure: hostCheck.port === 465 ? true : Boolean(eff.smtp_secure) && hostCheck.port !== 587,
                family: 4,
                auth: { user, pass },
                connectionTimeout: 10000,
                greetingTimeout: 10000,
                socketTimeout: 15000,
            });
            const info = await transporter.sendMail({ from: formatted, to: cleanTo, subject: cleanSubj, text, html, ...(replyTo ? { replyTo } : {}) });
            return { ok: true, messageId: info?.messageId };
        } catch (err) {
            return { ok: false, error: err?.message || 'Error enviando correo SMTP.' };
        }
    }

    async function fetchImapAlerts(override = {}) {
        const row = await ensureRow();
        const eff = { ...row, ...override };
        const useSmtp = eff.imap_use_smtp_creds !== 0;
        const hostCheck = await validateHostPortSafe(String(eff.imap_host || 'imap.gmail.com'), Number(eff.imap_port || 993), ALLOWED_IMAP_PORTS, 'IMAP');
        if (!hostCheck.ok) return hostCheck;
        const user = String((useSmtp ? eff.smtp_user || process.env.SMTP_USER : eff.imap_user) || '').trim();
        const pass = String(
            useSmtp ? (eff.smtpPassRaw ?? (decryptSecret(eff.smtp_pass_enc) || process.env.SMTP_PASS || '')) : (eff.imapPassRaw ?? decryptSecret(eff.imap_pass_enc) ?? '')
        ).trim().replace(/\s+/g, '');
        if (!user || !pass) return { ok: false, error: 'Falta usuario o contraseña de aplicación IMAP.' };

        const allowed = String(eff.imap_allowed_senders || DEFAULT_IMAP_ALLOWED_SENDERS).split(/[,\n;]+/).map((d) => d.trim().toLowerCase().replace(/^@+/, '')).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
        const lookbackHours = Math.max(6, Math.min(336, Number(eff.imap_lookback_hours) || 72));
        const matchDomain = (addr) => {
            const clean = String(addr || '').trim().toLowerCase();
            const at = clean.lastIndexOf('@');
            if (at < 0) return null;
            const dom = clean.slice(at + 1).replace(/[^a-z0-9.-]/g, '');
            return allowed.find((a) => dom === a || dom.endsWith(`.${a}`)) ? dom : null;
        };
        const extractAmounts = (text) => {
            const found = new Set();
            const parseNum = (raw) => {
                let s = String(raw || '').trim();
                if (/[.,]\d{1,2}$/.test(s)) s = s.split(/[.,](?=\d{1,2}$)/)[0];
                const n = Number(s.replace(/\D/g, ''));
                return Number.isFinite(n) ? Math.round(n) : 0;
            };
            for (const re of [
                /(?:\$|cop\s*)\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,9}(?:[.,][0-9]{1,2})?)/gi,
                /\b(?:valor|monto|por|transferencia(?:\s+de)?|recibiste|abon[oó]|pag[oó])\s*:?\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,9})\b/gi,
            ]) {
                let m;
                while ((m = re.exec(text)) !== null) {
                    const v = parseNum(m[1]);
                    if (v >= 1000 && v <= 500_000_000) found.add(v);
                }
            }
            return [...found];
        };

        const { ImapFlow } = await import('imapflow');
        const client = new ImapFlow({
            host: hostCheck.host,
            port: hostCheck.port,
            secure: hostCheck.port === 993 ? true : Boolean(eff.imap_secure),
            auth: { user, pass },
            logger: false,
            connectionTimeout: 6000,
            greetingTimeout: 6000,
            socketTimeout: 8000,
        });

        const since = new Date(Date.now() - lookbackHours * 3600 * 1000);
        const alerts = [];
        let totalChecked = 0;

        const runScan = async () => {
            await client.connect();
            const lock = await client.getMailboxLock('INBOX', { readOnly: true });
            try {
                const uids = await client.search({ since }, { uid: true });
                const recent = Array.isArray(uids) ? uids.slice(-60).reverse() : [];
                if (recent.length === 0) {
                    return { ok: true, alerts: [], totalChecked: 0, lookbackHours };
                }

                // Fase 1 (liviana): solo cabeceras para filtrar por dominio bancario sin descargar adjuntos ni cuerpos grandes
                const matchedHeaders = [];
                for await (const msg of client.fetch(recent, { uid: true, envelope: true, internalDate: true, size: true }, { uid: true })) {
                    totalChecked++;
                    const fromAddr = String(msg.envelope?.from?.[0]?.address || '').trim();
                    const domain = matchDomain(fromAddr);
                    if (!domain) continue;
                    if (Number(msg.size || 0) > 512000) continue;
                    matchedHeaders.push({
                        uid: Number(msg.uid),
                        fromAddr,
                        domain,
                        subject: String(msg.envelope?.subject || '').trim(),
                        messageId: String(msg.envelope?.messageId || '').trim(),
                        dateIso: (msg.internalDate instanceof Date ? msg.internalDate : new Date()).toISOString(),
                    });
                }

                // Fase 2: descargar `source` únicamente para los máx. 15 correos bancarios coincidentes
                const targetHeaders = matchedHeaders.sort((a, b) => b.uid - a.uid).slice(0, 15);
                for (const h of targetHeaders) {
                    const msg = await client.fetchOne(h.uid, { uid: true, source: true }, { uid: true });
                    if (!msg) continue;
                    const rawSource = Buffer.isBuffer(msg.source) ? msg.source.toString('utf8').slice(0, 120000) : '';
                    const body = `${h.subject}\n${rawSource.split(/\r?\n\r?\n/).slice(1).join('\n').slice(0, 20000)}`;
                    const norm = body.replace(/<[^>]+>/g, ' ').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
                    const fingerprint = crypto.createHash('sha256').update(h.messageId ? `mid:${h.messageId.toLowerCase()}` : `uid:${h.uid}|${h.dateIso}|${h.fromAddr}|${h.subject}`).digest('hex');
                    alerts.push({ fingerprint, senderDomain: h.domain, dateIso: h.dateIso, amountsCop: extractAmounts(body), norm, okDir: INCOMING_CREDIT_RE.test(norm) && !REJECT_OR_DEBIT_RE.test(norm) });
                }
            } finally {
                lock.release();
            }
            await client.logout().catch(() => {});
            return { ok: true, alerts, totalChecked, lookbackHours };
        };

        let timer;
        try {
            return await Promise.race([
                runScan(),
                new Promise((resolve) => {
                    timer = setTimeout(() => {
                        try { client.close(); } catch {}
                        resolve({ ok: false, error: 'Tiempo de espera agotado consultando el buzón IMAP (12s).' });
                    }, 12000);
                }),
            ]);
        } catch (err) {
            try { client.close(); } catch {}
            return { ok: false, error: err?.message || 'Error conectando por IMAP.' };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function testImap(override = {}) {
        const res = await fetchImapAlerts(override);
        if (!res.ok) return res;
        return {
            ok: true,
            totalChecked: res.totalChecked,
            bankAlertsFound: res.alerts.length,
            lookbackHours: res.lookbackHours,
            message: `Conexión IMAP solo lectura exitosa. Revisados ${res.totalChecked} correo(s) recientes (${res.alerts.length} alerta(s) de dominios bancarios).`,
        };
    }

    async function verifyPayment({ amountCop, reference, targetRef }) {
        await ensureTables();
        const expected = Math.max(0, Math.round(Number(amountCop) || 0));
        if (expected < 1000) return { ok: false, verified: false, error: 'Monto inválido para verificación.' };
        const res = await fetchImapAlerts();
        if (!res.ok) return { ok: false, verified: false, error: res.error };
        const refClean = String(reference || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

        const unused = [];
        for (const a of res.alerts) {
            if (!a.okDir) continue;
            const used = await getAsync(`SELECT 1 FROM verified_payment_emails WHERE email_fingerprint = ?`, [a.fingerprint]);
            if (used) continue;
            if (a.amountsCop.some((x) => x >= expected)) unused.push(a);
        }

        let matched = null;
        if (refClean.length >= 4) {
            const byRef = unused.filter((a) => a.norm.replace(/[^a-z0-9]/g, '').includes(refClean));
            if (byRef.length === 1) matched = byRef[0];
        } else {
            const exact = unused.filter((a) => a.amountsCop.includes(expected));
            if (exact.length === 1) matched = exact[0];
        }

        if (!matched) {
            return { ok: true, verified: false, error: 'No se encontró una alerta bancaria reciente única que coincida con ese monto/referencia.' };
        }
        const matchedAmountCop = matched.amountsCop.find((x) => x >= expected) || expected;
        await runAsync(
            `INSERT INTO verified_payment_emails (email_fingerprint, reference_ref, sender_domain, reference_code, amount_cop, email_date, verified_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [matched.fingerprint, String(targetRef || '').slice(0, 80), matched.senderDomain, String(reference || '').slice(0, 60), matchedAmountCop, matched.dateIso, Date.now()]
        );
        return { ok: true, verified: true, matchedAmountCop, senderDomain: matched.senderDomain, emailDate: matched.dateIso };
    }

    return { ensureRow, getSanitized, save, buildHtml, sendEmail, testImap, verifyPayment, isValidEmail };
}

module.exports = { createEmailService, DEFAULT_IMAP_ALLOWED_SENDERS };
