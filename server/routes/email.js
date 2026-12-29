const express = require('express');
const { createEmailService } = require('../services/emailService');
const { decryptSecret } = require('../utils/cryptoHelper');

module.exports = function createEmailRouter(db, verifyToken, requireRole) {
    const router = express.Router();
    const svc = createEmailService(db);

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
