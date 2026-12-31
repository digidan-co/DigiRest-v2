const express = require('express');
const { createEmailService } = require('../services/emailService');
const { decryptSecret } = require('../utils/cryptoHelper');

module.exports = function createEmailRouter(db, verifyToken, requireRole) {
    const router = express.Router();
    const svc = createEmailService(db);

    router.get('/status', verifyToken, requireRole(['admin', 'cajero']), async (_req, res) => {
        try {
            const data = await svc.getSanitized();
            const isReady = Boolean(
                data.enabled &&
                    (data.provider === 'resend'
                        ? data.hasResendApiKey && data.fromEmail
                        : data.smtpHost && data.smtpUser && data.hasSmtpPass)
            );
            return res.json({
                ok: true,
                enabled: Boolean(data.enabled),
                configured: isReady,
                provider: data.provider,
            });
        } catch (err) {
            return res.json({ ok: true, enabled: false, configured: false });
        }
    });

    router.post('/send-order', verifyToken, requireRole(['admin', 'cajero']), async (req, res) => {
        try {
            const body = req.body || {};
            const orderId = String(body.orderId || '').trim();
            const to = String(body.to || '').trim();
            if (!orderId) return res.status(400).json({ error: 'ID de pedido inválido.' });
            if (!svc.isValidEmail(to)) return res.status(400).json({ error: 'Ingresa un correo electrónico válido.' });

            const cfg = await svc.getSanitized();
            const isReady = Boolean(
                cfg.enabled &&
                    (cfg.provider === 'resend'
                        ? cfg.hasResendApiKey && cfg.fromEmail
                        : cfg.smtpHost && cfg.smtpUser && cfg.hasSmtpPass)
            );
            if (!isReady) {
                return res.status(400).json({ error: 'El servidor de correo no está configurado o activado en WhatsApp e IA.' });
            }

            const order = await new Promise((resolve, reject) => {
                db.get('SELECT * FROM orders WHERE id = ?', [orderId], (err, row) => {
                    if (err) reject(err);
                    else resolve(row || null);
                });
            });
            if (!order) return res.status(404).json({ error: 'Pedido no encontrado.' });

            let items = [];
            try { items = JSON.parse(order.items || '[]'); } catch (_) {}
            const fmtCop = (v) => `$${Math.round(Number(v) || 0).toLocaleString('es-CO')}`;
            const rawTs = order.timestamp && !String(order.timestamp).endsWith('Z') ? `${order.timestamp}Z` : order.timestamp;
            const dateText = rawTs
                ? new Date(rawTs).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium', timeStyle: 'short' })
                : (order.displayDate || '—');

            const itemLines = (Array.isArray(items) ? items : []).map((it) => {
                const qty = Number(it.qty ?? it.quantity ?? 1) || 1;
                const name = String(it.name || 'Producto');
                const variant = it.variant_name ? ` (${it.variant_name})` : '';
                const tops = Array.isArray(it.toppings) && it.toppings.length > 0
                    ? ` + ${it.toppings.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean).join(', ')}`
                    : '';
                const unitPrice = Number(it.price || 0);
                return `${qty}x ${name}${variant}${tops} — ${fmtCop(unitPrice * qty)}`;
            });

            const details = [
                { label: 'Pedido', value: `#${order.id}` },
                { label: 'Fecha', value: dateText },
                { label: 'Cliente', value: order.client || 'Cliente General' },
                { label: 'Modalidad', value: `${order.type || 'General'}${order.tableNum ? ` · Mesa ${order.tableNum}` : ''}` },
                { label: 'Estado', value: order.status || '—' },
                { label: 'Pago', value: order.payment || '—' },
            ];
            if (itemLines.length > 0) details.push({ label: 'Detalle', value: itemLines.join(' | ') });
            if (Number(order.delivery_fee || 0) > 0) details.push({ label: 'Domicilio', value: fmtCop(order.delivery_fee) });
            if (Number(order.tip || 0) > 0) details.push({ label: 'Propina', value: fmtCop(order.tip) });
            if (Number(order.discount || 0) > 0) details.push({ label: 'Descuento', value: `-${fmtCop(order.discount)}` });
            details.push({ label: 'Total', value: fmtCop(order.total || 0) });

            const html = svc.buildHtml({
                title: `Comprobante de pedido #${order.id}`,
                badge: order.status || 'Pedido',
                intro: `Adjuntamos el resumen del pedido #${order.id} registrado en el restaurante.`,
                details,
            });
            const text = details.map((d) => `${d.label}: ${d.value}`).join('\n');
            const out = await svc.sendEmail({
                to,
                subject: `Comprobante Pedido #${order.id}`,
                html,
                text,
            });
            if (!out.ok) return res.status(400).json({ error: out.error || 'No se pudo enviar el correo.' });
            return res.json({ ok: true, message: `Comprobante #${order.id} enviado a ${to}.` });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error enviando pedido por correo.' });
        }
    });

    router.get('/', verifyToken, requireRole(['admin']), async (_req, res) => {
        try {
            const data = await svc.getSanitized();
            return res.json({ ok: true, data });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error cargando correo.' });
        }
    });

    router.put('/', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const body = req.body || {};
            if (body.fromEmail && !svc.isValidEmail(body.fromEmail)) return res.status(400).json({ error: 'Correo remitente inválido.' });
            if (body.replyTo && !svc.isValidEmail(body.replyTo)) return res.status(400).json({ error: 'Correo Reply-To inválido.' });
            const data = await svc.save(body);
            return res.json({ ok: true, data });
        } catch (err) {
            return res.status(400).json({ error: err.message || 'Error guardando correo.' });
        }
    });

    router.post('/test', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const body = req.body || {};
            const testTo = String(body.testTo || '').trim();
            if (!svc.isValidEmail(testTo)) return res.status(400).json({ error: 'Ingresa un correo de destino válido.' });
            const cur = await svc.ensureRow();
            const override = {
                provider: body.provider === 'resend' ? 'resend' : 'smtp',
                smtp_host: body.smtpHost || cur.smtp_host,
                smtp_port: body.smtpPort !== undefined ? Number(body.smtpPort) : cur.smtp_port,
                smtp_secure: typeof body.smtpSecure === 'boolean' ? (body.smtpSecure ? 1 : 0) : cur.smtp_secure,
                smtp_user: body.smtpUser ?? cur.smtp_user,
                from_name: body.fromName ?? cur.from_name,
                from_email: body.fromEmail || cur.from_email,
                reply_to: body.replyTo ?? cur.reply_to,
                smtpPassRaw:
                    typeof body.smtpPass === 'string' && body.smtpPass.trim() && body.smtpPass.trim() !== '••••••••'
                        ? body.smtpPass.trim().replace(/\s+/g, '')
                        : decryptSecret(cur.smtp_pass_enc) || process.env.SMTP_PASS || '',
                resendApiKeyRaw:
                    typeof body.resendApiKey === 'string' && body.resendApiKey.trim() && body.resendApiKey.trim() !== '••••••••'
                        ? body.resendApiKey.trim()
                        : undefined,
            };
            const html = svc.buildHtml({
                title: 'Correo de prueba exitoso',
                badge: override.provider === 'resend' ? 'Resend API' : 'SMTP / Gmail',
                intro: 'La configuración de correo electrónico de DigiRest está funcionando correctamente.',
                details: [
                    { label: 'Proveedor', value: override.provider === 'resend' ? 'Resend API (HTTPS)' : `${override.smtp_host}:${override.smtp_port}` },
                    { label: 'Remitente', value: override.from_email || override.smtp_user || '—' },
                ],
            });
            const out = await svc.sendEmail({ to: testTo, subject: 'Prueba de correo · DigiRest', html, text: 'Prueba de correo exitosa · DigiRest', override });
            if (!out.ok) return res.status(400).json({ error: out.error });
            return res.json({ ok: true, message: `Correo de prueba enviado a ${testTo}.` });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error probando correo.' });
        }
    });

    router.post('/test-imap', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const body = req.body || {};
            const cur = await svc.ensureRow();
            const override = {
                imap_host: body.imapHost || cur.imap_host,
                imap_port: body.imapPort !== undefined ? Number(body.imapPort) : cur.imap_port,
                imap_secure: typeof body.imapSecure === 'boolean' ? (body.imapSecure ? 1 : 0) : cur.imap_secure,
                imap_use_smtp_creds: typeof body.imapUseSmtpCreds === 'boolean' ? (body.imapUseSmtpCreds ? 1 : 0) : cur.imap_use_smtp_creds,
                imap_user: body.imapUser ?? cur.imap_user,
                smtp_user: body.smtpUser ?? cur.smtp_user,
                imap_allowed_senders: body.imapAllowedSenders ?? cur.imap_allowed_senders,
                imap_lookback_hours: body.imapLookbackHours !== undefined ? Number(body.imapLookbackHours) : cur.imap_lookback_hours,
                imapPassRaw:
                    typeof body.imapPass === 'string' && body.imapPass.trim() && body.imapPass.trim() !== '••••••••'
                        ? body.imapPass.trim().replace(/\s+/g, '')
                        : undefined,
                smtpPassRaw:
                    typeof body.smtpPass === 'string' && body.smtpPass.trim() && body.smtpPass.trim() !== '••••••••'
                        ? body.smtpPass.trim().replace(/\s+/g, '')
                        : undefined,
            };
            const out = await svc.testImap(override);
            if (!out.ok) return res.status(400).json({ error: out.error });
            return res.json(out);
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error probando IMAP.' });
        }
    });

    router.post('/verify-payment', verifyToken, requireRole(['admin', 'cajero']), async (req, res) => {
        try {
            const body = req.body || {};
            const out = await svc.verifyPayment({
                amountCop: Number(body.amountCop || 0),
                reference: body.reference ? String(body.reference) : undefined,
                targetRef: body.targetRef ? String(body.targetRef) : undefined,
            });
            if (!out.ok) return res.status(400).json({ error: out.error });
            return res.json(out);
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error verificando pago.' });
        }
    });

    return router;
};
