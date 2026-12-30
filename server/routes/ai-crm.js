const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const db = require('../db');
const { verifyToken, requireRole, isSupportMasterUser } = require('./auth');
const checkFeature = require('../middleware/checkFeature');
const { getFeatures } = require('../config/features');
const { encryptSecret, decryptSecret, maskSecret } = require('../utils/cryptoHelper');
const { logAudit } = require('../utils/auditLogger');
const {
    getSaasConfig,
    getAiPolicy,
    reportAiUsage,
    verifyRawSaaSWebhookSignature,
    getWhatsAppEmbeddedConfigFromSaas,
    exchangeWhatsAppEmbeddedCodeViaSaas,
    disconnectWhatsAppEmbeddedViaSaas,
} = require('../saasService');
const {
    GRAPH_VERSION,
    CRM_INBOX_ROOMS,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_SYSTEM_INSTRUCTIONS,
    ALLOWED_AI_PROVIDERS,
    inferAiProvider,
    resolveAiApiKeyMeta,
    normalizePhone,
    sanitizeContactDisplayName,
    upsertSyncedContactName,
    isWithin24Hours,
    validateAiEndpoint,
    parseOrderNotifyStatuses,
    ensureConfigRow,
    buildRestaurantContext,
    sendWhatsAppTemplate,
    sendAndRecordOutboundText,
    isSimulatedConversation,
    getOrCreateConversation,
    saveAndEmitMessage,
    evaluateAndGenerateBotReply,
    processWebhookPayload,
    getRecentCustomerOrders,
    matchCustomerByPhone,
    getCrmMetricsSummary,
} = require('../services/aiCrmService');

const ALLOWED_PROVIDERS = new Set(['direct', 'tech_provider']);
const ALLOWED_CONV_MODES = new Set(['bot', 'human', 'closed']);
const CURRENT_DPA_VERSION = '2026.1';

let lastWebhookDiagnostic = null;

const getAsync = (sql, params = []) =>
    new Promise((resolve, reject) => db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row))));

const allAsync = (sql, params = []) =>
    new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || []))));

const runAsync = (sql, params = []) =>
    new Promise((resolve, reject) =>
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        })
    );

function buildWebhookUrl(req) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:3000').split(',')[0].trim();
    return `${proto}://${host}/api/ai-crm/webhook`;
}

function sanitizeConfigForClient(row, req, saasAiPolicy = null, isMaster = false) {
    const plainAccess = decryptSecret(row.access_token_enc);
    const plainSecret = decryptSecret(row.app_secret_enc);
    const modelLockedBySaas = Boolean(saasAiPolicy?.managed && saasAiPolicy?.ai_model_locked);
    const resolvedModel = modelLockedBySaas
        ? (saasAiPolicy.ai_model || row.ai_model || DEFAULT_GEMINI_MODEL)
        : (row.ai_model || DEFAULT_GEMINI_MODEL);
    const resolvedProvider = modelLockedBySaas
        ? (ALLOWED_AI_PROVIDERS.has(saasAiPolicy.ai_provider) ? saasAiPolicy.ai_provider : inferAiProvider(resolvedModel, row.ai_provider))
        : (ALLOWED_AI_PROVIDERS.has(row.ai_provider) ? row.ai_provider : inferAiProvider(resolvedModel, 'gemini'));
    const aiKeyMeta = resolveAiApiKeyMeta(resolvedProvider, row.ai_api_key_enc);
    const plainAiKey = aiKeyMeta.apiKey;

    const safePolicy = saasAiPolicy && saasAiPolicy.managed
        ? (isMaster
            ? saasAiPolicy
            : {
                managed: true,
                plan_nombre: saasAiPolicy.plan_nombre || '',
                categoria_plan: saasAiPolicy.categoria_plan || '',
                ia_incluida: Boolean(saasAiPolicy.ia_incluida),
                ai_model_locked: Boolean(saasAiPolicy.ai_model_locked),
                limite_conversaciones_mes: Number(saasAiPolicy.limite_conversaciones_mes || 0),
                limite_mensajes_mes: Number(saasAiPolicy.limite_mensajes_mes || 0),
                extra_ai_credits: Number(saasAiPolicy.extra_ai_credits || 0),
                next_bag_expiry: saasAiPolicy.next_bag_expiry || null,
                quota_exceeded: Boolean(saasAiPolicy.quota_exceeded),
                usage: saasAiPolicy.usage
                    ? {
                        conversaciones_count: Number(saasAiPolicy.usage.conversaciones_count || 0),
                        mensajes_count: Number(saasAiPolicy.usage.mensajes_count || 0),
                    }
                    : null,
            })
        : { managed: false };

    return {
        providerMode: row.provider_mode || 'direct',
        phoneNumberId: isMaster ? (row.phone_number_id || '') : '',
        wabaId: isMaster ? (row.waba_id || '') : '',
        hasPhoneConnection: Boolean(row.phone_number_id),
        displayPhone: row.display_phone || '',
        verifiedName: row.verified_name || '',
        qualityRating: row.quality_rating || '',
        verifyToken: isMaster ? (row.verify_token || '') : '',
        webhookUrl: isMaster ? buildWebhookUrl(req) : '',
        hasAccessToken: Boolean(plainAccess),
        accessTokenMask: isMaster ? maskSecret(plainAccess) : '',
        hasAppSecret: Boolean(plainSecret),
        appSecretMask: isMaster ? maskSecret(plainSecret) : '',
        metaAppId: isMaster ? (row.meta_app_id || '') : '',
        embeddedConfigId: isMaster ? (row.embedded_config_id || '') : '',
        aiEnabled: Boolean(row.ai_enabled),
        aiProvider: isMaster ? resolvedProvider : '',
        aiModel: isMaster ? resolvedModel : '',
        saasAiPolicy: safePolicy,
        hasAiApiKey: Boolean(plainAiKey),
        usingEnvAiKey: aiKeyMeta.source === 'env',
        aiApiKeyMask: (isMaster && !modelLockedBySaas && aiKeyMeta.source === 'db') ? maskSecret(plainAiKey) : '',
        aiCustomEndpoint: isMaster ? (row.ai_custom_endpoint || '') : '',
        botName: row.bot_name || 'Asistente Virtual',
        systemInstructions: row.system_instructions || DEFAULT_SYSTEM_INSTRUCTIONS,
        defaultSystemInstructions: DEFAULT_SYSTEM_INSTRUCTIONS,
        welcomeDisclaimer: row.welcome_disclaimer || '',
        humanHandoffMinutes: Number(row.human_handoff_minutes) || 45,
        activeHoursOnly: Boolean(row.active_hours_only),
        optOutKeywords: row.opt_out_keywords || 'STOP,NO MAS,NO MÁS,CANCELAR,BAJA',
        aiAllowOrderCreation: Boolean(row.ai_allow_order_creation),
        aiResponseLength: ['short', 'balanced', 'detailed'].includes(String(row.ai_response_length || ''))
            ? String(row.ai_response_length)
            : 'balanced',
        orderNotifyEnabled: Boolean(row.order_notify_enabled),
        orderNotifyStatuses: parseOrderNotifyStatuses(row.order_notify_statuses_json),
        maxAiRepliesPerHour: Number(row.max_ai_replies_per_hour) || 25,
        operationMode: ['full', 'standard', 'saving'].includes(String(row.operation_mode || '').toLowerCase())
            ? String(row.operation_mode).toLowerCase()
            : 'full',
        publicMenuUrl: row.public_menu_url || '',
        reviewFollowupEnabled: row.review_followup_enabled !== 0,
        reviewFollowupMinutes: Number(row.review_followup_minutes) || 30,
        reviewFollowupAutoPublish: row.review_followup_auto_publish !== 0,
        connectionStatus: row.connection_status || 'disconnected',
        lastVerifiedAt: row.last_verified_at || null,
        updatedAt: row.updated_at || null,
        dpaAccepted: Boolean(row.dpa_accepted),
        dpaVersion: row.dpa_version || null,
        dpaAcceptedAt: row.dpa_accepted_at || null,
        dpaAcceptedBy: row.dpa_accepted_by || null,
        currentDpaVersion: CURRENT_DPA_VERSION,
        features: getFeatures(),
    };
}

function timingSafeTextEqual(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = function (io) {
    const router = express.Router();

    // ============================================================
    // 1. META WEBHOOK ENDPOINTS (Challenge GET & Events POST)
    // ============================================================
    router.get('/webhook', async (req, res) => {
        try {
            const mode = req.query['hub.mode'];
            const token = req.query['hub.verify_token'];
            const challenge = req.query['hub.challenge'];
            const row = await ensureConfigRow();

            if (mode === 'subscribe' && timingSafeTextEqual(token, row.verify_token)) {
                return res.status(200).send(String(challenge || ''));
            }
            return res.status(403).send('Verification failed');
        } catch (err) {
            return res.status(500).send('Webhook error');
        }
    });

    router.post('/webhook', async (req, res) => {
        try {
            const row = await ensureConfigRow();
            const rawPayload = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');
            const digidanSig = String(req.headers['x-digidan-signature'] || '');
            const digidanTs = String(req.headers['x-digidan-timestamp'] || '');

            if (digidanSig && digidanTs) {
                // Webhook relayed from central Tech Provider hub (app.digidan.co)
                if (!verifyRawSaaSWebhookSignature(digidanTs, digidanSig, rawPayload)) {
                    lastWebhookDiagnostic = {
                        receivedAt: new Date().toISOString(),
                        status: 'hmac_error',
                        detail: 'Firma X-Digidan-Signature no coincide con SAAS_TENANT_KEY.',
                    };
                    console.warn('⚠️ [AI-CRM Webhook] 401 Firma central Digidan inválida');
                    return res.status(401).json({ error: 'Firma central Digidan inválida' });
                }
            } else {
                const appSecret = decryptSecret(row.app_secret_enc);
                // Meta signs direct webhook payloads with X-Hub-Signature-256 = sha256=<hmac>
                if (appSecret) {
                    const sig = String(req.headers['x-hub-signature-256'] || '');
                    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(rawPayload).digest('hex')}`;
                    if (!timingSafeTextEqual(sig, expected)) {
                        lastWebhookDiagnostic = {
                            receivedAt: new Date().toISOString(),
                            status: 'hmac_error',
                            detail: 'Firma X-Hub-Signature-256 no coincide con el Meta App Secret guardado.',
                        };
                        console.warn('⚠️ [AI-CRM Webhook] 401 HMAC inválida:', lastWebhookDiagnostic.detail);
                        return res.status(401).json({ error: 'Firma Meta X-Hub-Signature-256 inválida' });
                    }
                }
            }

            let messagesCount = 0;
            let statusesCount = 0;
            for (const entry of Array.isArray(req.body?.entry) ? req.body.entry : []) {
                for (const ch of Array.isArray(entry?.changes) ? entry.changes : []) {
                    messagesCount += Array.isArray(ch?.value?.messages) ? ch.value.messages.length : 0;
                    statusesCount += Array.isArray(ch?.value?.statuses) ? ch.value.statuses.length : 0;
                }
            }
            lastWebhookDiagnostic = {
                receivedAt: new Date().toISOString(),
                status: req.body?.object === 'whatsapp_business_account' ? 'ok' : 'ignored',
                object: String(req.body?.object || ''),
                messagesCount,
                statusesCount,
                detail:
                    req.body?.object === 'whatsapp_business_account'
                        ? `Webhook recibido OK (${messagesCount} mensaje(s), ${statusesCount} estado(s)).`
                        : `Objeto recibido: ${String(req.body?.object || 'desconocido')}`,
            };
            console.log(`📩 [AI-CRM Webhook] ${lastWebhookDiagnostic.detail}`);

            // Always acknowledge Meta within 200ms–5s to avoid retries
            res.status(200).send('EVENT_RECEIVED');

            if (io && req.body?.object === 'whatsapp_business_account') {
                io.to('admin').emit('crm_webhook_ping', {
                    timestamp: new Date().toISOString(),
                    entries: Array.isArray(req.body.entry) ? req.body.entry.length : 0,
                    messagesCount,
                    statusesCount,
                    diagnostic: lastWebhookDiagnostic,
                });
            }

            if (req.body?.object === 'whatsapp_business_account') {
                const feat = getFeatures();
                setImmediate(() => {
                    processWebhookPayload(req.body, io, feat.aiCrmBot).catch((err) => {
                        console.error('❌ [AI-CRM Async Webhook Error]:', err.message);
                    });
                });
            }
        } catch (err) {
            console.error('❌ [AI-CRM Webhook Error]:', err.message);
            lastWebhookDiagnostic = {
                receivedAt: new Date().toISOString(),
                status: 'error',
                detail: err.message || 'Error procesando webhook',
            };
            if (!res.headersSent) res.status(200).send('EVENT_RECEIVED');
        }
    });

    // ============================================================
    // 2. ADMIN VISUAL CONFIGURATION & COMPLIANCE SETTINGS
    // ============================================================
    router.get('/config', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const [row, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            return res.json({
                success: true,
                data: {
                    ...sanitizeConfigForClient(row, req, saasAiPolicy, isMaster),
                    webhookDiagnostic: isMaster ? lastWebhookDiagnostic : null,
                },
            });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando configuración CRM & IA' });
        }
    });

    router.put('/config', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const [current, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            const body = req.body || {};
            const modelLockedBySaas = Boolean(saasAiPolicy?.managed && saasAiPolicy?.ai_model_locked);

            // Solo digidanMasterAdmin puede modificar infraestructura, credenciales Meta o motor/API Key de IA
            const providerMode = isMaster && ALLOWED_PROVIDERS.has(body.providerMode)
                ? body.providerMode
                : current.provider_mode;
            const aiProvider = isMaster
                ? (modelLockedBySaas
                    ? (ALLOWED_AI_PROVIDERS.has(saasAiPolicy.ai_provider) ? saasAiPolicy.ai_provider : inferAiProvider(saasAiPolicy.ai_model || current.ai_model, current.ai_provider))
                    : (ALLOWED_AI_PROVIDERS.has(body.aiProvider) ? body.aiProvider : current.ai_provider))
                : current.ai_provider;
            const phoneNumberId = isMaster
                ? String(body.phoneNumberId ?? current.phone_number_id ?? '').trim().slice(0, 64)
                : String(current.phone_number_id || '').trim();
            const wabaId = isMaster
                ? String(body.wabaId ?? current.waba_id ?? '').trim().slice(0, 64)
                : String(current.waba_id || '').trim();
            const metaAppId = isMaster
                ? String(body.metaAppId ?? current.meta_app_id ?? '').trim().slice(0, 64)
                : String(current.meta_app_id || '').trim();
            const embeddedConfigId = isMaster
                ? String(body.embeddedConfigId ?? current.embedded_config_id ?? '').trim().slice(0, 64)
                : String(current.embedded_config_id || '').trim();
            const aiModel = isMaster
                ? (modelLockedBySaas
                    ? (String(saasAiPolicy.ai_model || current.ai_model || DEFAULT_GEMINI_MODEL).trim().slice(0, 80) || DEFAULT_GEMINI_MODEL)
                    : (String(body.aiModel ?? current.ai_model ?? DEFAULT_GEMINI_MODEL).trim().slice(0, 80) || DEFAULT_GEMINI_MODEL))
                : (modelLockedBySaas
                    ? (String(saasAiPolicy.ai_model || current.ai_model || DEFAULT_GEMINI_MODEL).trim().slice(0, 80) || DEFAULT_GEMINI_MODEL)
                    : String(current.ai_model || DEFAULT_GEMINI_MODEL).trim());
            const aiCustomEndpoint = isMaster && aiProvider === 'custom'
                ? validateAiEndpoint(body.aiCustomEndpoint ?? current.ai_custom_endpoint ?? '')
                : (current.ai_custom_endpoint || '');

            const botName = String(body.botName ?? current.bot_name ?? 'Asistente Virtual').trim().slice(0, 80);
            const rawInstructions = String(body.systemInstructions ?? current.system_instructions ?? '').trim();
            const systemInstructions = (rawInstructions || DEFAULT_SYSTEM_INSTRUCTIONS).slice(0, 3000);
            const welcomeDisclaimer = String(body.welcomeDisclaimer ?? current.welcome_disclaimer ?? '').trim().slice(0, 600);
            const optOutKeywords = String(body.optOutKeywords ?? current.opt_out_keywords ?? 'STOP,NO MAS,NO MÁS,CANCELAR,BAJA').trim().slice(0, 200);
            const humanHandoffMinutes = Math.max(5, Math.min(1440, parseInt(body.humanHandoffMinutes, 10) || current.human_handoff_minutes || 45));

            const aiEnabled = body.aiEnabled !== undefined ? (body.aiEnabled ? 1 : 0) : current.ai_enabled;
            if (aiEnabled && !current.dpa_accepted && !isMaster) {
                return res.status(403).json({
                    error: 'Debes aceptar primero el Acuerdo de Tratamiento de Datos (DPA) antes de activar el Asistente IA.',
                    code: 'DPA_REQUIRED',
                });
            }
            const activeHoursOnly = body.activeHoursOnly !== undefined ? (body.activeHoursOnly ? 1 : 0) : current.active_hours_only;
            const aiAllowOrderCreation = body.aiAllowOrderCreation !== undefined
                ? (body.aiAllowOrderCreation ? 1 : 0)
                : (current.ai_allow_order_creation ? 1 : 0);
            const orderNotifyEnabled = body.orderNotifyEnabled !== undefined
                ? (body.orderNotifyEnabled ? 1 : 0)
                : (current.order_notify_enabled ? 1 : 0);
            const orderNotifyStatusesJson = body.orderNotifyStatuses !== undefined
                ? JSON.stringify(parseOrderNotifyStatuses(body.orderNotifyStatuses))
                : (current.order_notify_statuses_json || JSON.stringify(parseOrderNotifyStatuses(null)));
            const maxAiRepliesPerHour = Math.max(5, Math.min(200, parseInt(body.maxAiRepliesPerHour, 10) || current.max_ai_replies_per_hour || 25));
            const rawLen = String(body.aiResponseLength ?? current.ai_response_length ?? 'balanced').trim().toLowerCase();
            const aiResponseLength = ['short', 'balanced', 'detailed'].includes(rawLen) ? rawLen : 'balanced';
            const rawOpMode = String(body.operationMode ?? current.operation_mode ?? 'full').trim().toLowerCase();
            const operationMode = ['full', 'standard', 'saving'].includes(rawOpMode) ? rawOpMode : 'full';
            let publicMenuUrl = String(body.publicMenuUrl ?? current.public_menu_url ?? '').trim().slice(0, 250);
            if (publicMenuUrl && !/^https?:\/\//i.test(publicMenuUrl)) {
                publicMenuUrl = `https://${publicMenuUrl}`;
            }
            if (publicMenuUrl) {
                try {
                    const parsedMenuUrl = new URL(publicMenuUrl);
                    publicMenuUrl = `${parsedMenuUrl.protocol}//${parsedMenuUrl.host}${parsedMenuUrl.pathname}`.replace(/\/+$/, '');
                } catch {
                    return res.status(400).json({ error: 'La URL pública de la carta web no es válida.' });
                }
            }
            const reviewFollowupEnabled = body.reviewFollowupEnabled !== undefined
                ? (body.reviewFollowupEnabled ? 1 : 0)
                : (current.review_followup_enabled !== 0 ? 1 : 0);
            const reviewFollowupMinutes = body.reviewFollowupMinutes !== undefined
                ? Math.max(5, Math.min(240, parseInt(body.reviewFollowupMinutes, 10) || 30))
                : (Number(current.review_followup_minutes) || 30);
            const reviewFollowupAutoPublish = body.reviewFollowupAutoPublish !== undefined
                ? (body.reviewFollowupAutoPublish ? 1 : 0)
                : (current.review_followup_auto_publish !== 0 ? 1 : 0);

            // Secrets: solo digidanMasterAdmin puede reemplazar secretos o API Key
            const accessTokenEnc = (isMaster && typeof body.accessToken === 'string' && body.accessToken.trim())
                ? encryptSecret(body.accessToken.trim())
                : current.access_token_enc;
            const appSecretEnc = (isMaster && typeof body.appSecret === 'string' && body.appSecret.trim())
                ? encryptSecret(body.appSecret.trim())
                : current.app_secret_enc;
            const aiApiKeyEnc = (isMaster && typeof body.aiApiKey === 'string' && body.aiApiKey.trim())
                ? encryptSecret(body.aiApiKey.trim())
                : current.ai_api_key_enc;

            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    provider_mode = ?, phone_number_id = ?, waba_id = ?,
                    meta_app_id = ?, embedded_config_id = ?,
                    access_token_enc = ?, app_secret_enc = ?,
                    ai_enabled = ?, ai_provider = ?, ai_model = ?,
                    ai_api_key_enc = ?, ai_custom_endpoint = ?,
                    bot_name = ?, system_instructions = ?, welcome_disclaimer = ?,
                    human_handoff_minutes = ?, active_hours_only = ?, opt_out_keywords = ?,
                    ai_allow_order_creation = ?, ai_response_length = ?, order_notify_enabled = ?,
                    order_notify_statuses_json = ?, max_ai_replies_per_hour = ?,
                    operation_mode = ?, public_menu_url = ?,
                    review_followup_enabled = ?, review_followup_minutes = ?,
                    review_followup_auto_publish = ?,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`,
                [
                    providerMode, phoneNumberId || null, wabaId || null,
                    metaAppId || null, embeddedConfigId || null,
                    accessTokenEnc, appSecretEnc,
                    aiEnabled, aiProvider, aiModel,
                    aiApiKeyEnc, aiCustomEndpoint || null,
                    botName, systemInstructions || null, welcomeDisclaimer || null,
                    humanHandoffMinutes, activeHoursOnly, optOutKeywords,
                    aiAllowOrderCreation, aiResponseLength, orderNotifyEnabled,
                    orderNotifyStatusesJson, maxAiRepliesPerHour,
                    operationMode, publicMenuUrl || null,
                    reviewFollowupEnabled, reviewFollowupMinutes,
                    reviewFollowupAutoPublish,
                ]
            );

            logAudit('CRM_AI_CONFIG_UPDATE', req.user?.id || 'admin', req.ip, {
                providerMode,
                aiProvider,
                aiEnabled: Boolean(aiEnabled),
                operationMode,
            });

            const updated = await ensureConfigRow();
            return res.json({
                success: true,
                message: 'Configuración de WhatsApp & IA guardada de forma segura',
                data: sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
            });
        } catch (err) {
            return res.status(400).json({ error: err.message || 'Error guardando configuración CRM & IA' });
        }
    });

    router.post('/dpa/accept', verifyToken, requireRole(['admin']), checkFeature('aiCrm'), async (req, res) => {
        try {
            if (req.body?.accepted !== true) {
                return res.status(400).json({ error: 'Debes confirmar expresamente la aceptación del acuerdo.' });
            }

            await ensureConfigRow();
            const isMaster = isSupportMasterUser(req.user);
            const acceptedBy = String(req.user?.name || req.user?.username || req.user?.id || 'Administrador').trim().slice(0, 120);
            const acceptedIp = String(req.ip || '').trim().slice(0, 80);

            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    dpa_accepted = 1,
                    dpa_version = ?,
                    dpa_accepted_at = CURRENT_TIMESTAMP,
                    dpa_accepted_by = ?,
                    dpa_accepted_ip = ?,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`,
                [CURRENT_DPA_VERSION, acceptedBy, acceptedIp]
            );

            logAudit('CRM_DPA_ACCEPTED', req.user?.id || 'admin', req.ip, {
                version: CURRENT_DPA_VERSION,
                acceptedBy,
                userName: req.user?.name,
            });

            const updated = await ensureConfigRow();
            let saasAiPolicy = null;
            try { saasAiPolicy = await getAiPolicy(); } catch (_) {}

            return res.json({
                success: true,
                message: 'Acuerdo de Tratamiento de Datos aceptado correctamente.',
                data: sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
            });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo registrar la aceptación del acuerdo.' });
        }
    });

    router.post('/regenerate-verify-token', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            if (!isSupportMasterUser(req.user)) {
                return res.status(403).json({ error: 'Acción no permitida para este usuario' });
            }
            const nextToken = `dg_wa_${crypto.randomBytes(16).toString('hex')}`;
            await ensureConfigRow();
            await runAsync(
                `UPDATE crm_whatsapp_config SET verify_token = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 'default'`,
                [nextToken]
            );
            logAudit('CRM_VERIFY_TOKEN_REGENERATED', req.user?.id || 'admin', req.ip, {});
            const updated = await ensureConfigRow();
            const saasAiPolicy = await getAiPolicy().catch(() => ({ managed: false }));
            return res.json({ success: true, data: sanitizeConfigForClient(updated, req, saasAiPolicy, true) });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo regenerar el Verify Token' });
        }
    });

    // ============================================================
    // 3. LIVE META CLOUD API & AI PROVIDER CONNECTION TESTS
    // ============================================================
    router.post('/test-meta-connection', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const current = await ensureConfigRow();
            const phoneNumberId = isMaster
                ? String(req.body?.phoneNumberId || current.phone_number_id || '').trim()
                : String(current.phone_number_id || '').trim();
            const wabaId = isMaster
                ? String(req.body?.wabaId || current.waba_id || '').trim()
                : String(current.waba_id || '').trim();
            const rawToken = (isMaster && String(req.body?.accessToken || '').trim())
                ? String(req.body.accessToken).trim()
                : decryptSecret(current.access_token_enc);

            if (!phoneNumberId || !rawToken) {
                return res.status(400).json({ error: isMaster ? 'Debes ingresar el Phone Number ID y el Token de acceso de Meta' : 'La línea de WhatsApp aún no ha sido vinculada' });
            }
            if (!/^[0-9]{5,30}$/.test(phoneNumberId)) {
                return res.status(400).json({ error: 'El Phone Number ID debe contener solo dígitos' });
            }

            const metaRes = await axios.get(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}`,
                {
                    params: { fields: 'display_phone_number,verified_name,quality_rating,status,code_verification_status,name_status' },
                    headers: { Authorization: `Bearer ${rawToken}` },
                    timeout: 10000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                }
            );

            if (metaRes.status < 200 || metaRes.status >= 300) {
                const metaErr = metaRes.data?.error?.message || `Meta respondió con estado ${metaRes.status}`;
                await runAsync(
                    `UPDATE crm_whatsapp_config SET connection_status = 'error', updated_at = CURRENT_TIMESTAMP WHERE id = 'default'`
                );
                return res.status(400).json({ error: `Error de Meta Cloud API: ${metaErr}` });
            }

            // Ensure WABA is explicitly subscribed to this Meta App so inbound webhooks are delivered
            let wabaSubscribed = null;
            let wabaSubMessage = '';
            if (wabaId && /^[0-9]{5,30}$/.test(wabaId)) {
                try {
                    const subRes = await axios.post(
                        `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/subscribed_apps`,
                        {},
                        {
                            headers: { Authorization: `Bearer ${rawToken}` },
                            timeout: 10000,
                            maxRedirects: 0,
                            validateStatus: () => true,
                        }
                    );
                    if (subRes.status >= 200 && subRes.status < 300 && subRes.data?.success !== false) {
                        wabaSubscribed = true;
                        wabaSubMessage = 'WABA suscrita al Webhook correctamente';
                    } else {
                        wabaSubscribed = false;
                        wabaSubMessage = subRes.data?.error?.message || `HTTP ${subRes.status} al suscribir WABA`;
                    }
                } catch (subErr) {
                    wabaSubscribed = false;
                    wabaSubMessage = subErr.message || 'Error consultando subscribed_apps';
                }
            }

            const info = metaRes.data || {};
            const resolvedQuality = (info.quality_rating && String(info.quality_rating).toUpperCase() !== 'UNKNOWN')
                ? info.quality_rating
                : (info.status || info.quality_rating || null);
            const phoneToSave = isMaster
                ? (String(req.body?.phoneNumberId || '').trim() || current.phone_number_id)
                : current.phone_number_id;
            const wabaToSave = wabaId || current.waba_id;
            const accessToSave = (isMaster && String(req.body?.accessToken || '').trim())
                ? encryptSecret(String(req.body.accessToken).trim())
                : current.access_token_enc;

            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    phone_number_id = ?, waba_id = ?, access_token_enc = ?,
                    display_phone = ?, verified_name = ?, quality_rating = ?,
                    connection_status = 'connected', last_verified_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`,
                [phoneToSave || null, wabaToSave || null, accessToSave, info.display_phone_number || null, info.verified_name || null, resolvedQuality]
            );

            const [updated, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            return res.json({
                success: true,
                message: isMaster
                    ? (wabaSubscribed === true
                        ? 'Conexión oficial verificada y WABA suscrita al Webhook de Meta'
                        : 'Conexión oficial verificada con Meta Cloud API')
                    : 'Línea de WhatsApp verificada y operativa',
                meta: {
                    display_phone_number: info.display_phone_number || null,
                    verified_name: info.verified_name || null,
                    quality_rating: info.quality_rating || null,
                    ...(isMaster ? { wabaSubscribed, wabaSubMessage } : {}),
                },
                data: {
                    ...sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
                    webhookDiagnostic: isMaster ? lastWebhookDiagnostic : null,
                },
            });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'No se pudo conectar con Meta Graph API' });
        }
    });

    router.post('/test-ai-connection', verifyToken, requireRole(['admin']), checkFeature('aiCrmBot'), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const [current, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            const modelLockedBySaas = Boolean(saasAiPolicy?.managed && saasAiPolicy?.ai_model_locked);
            const model = isMaster
                ? (modelLockedBySaas
                    ? String(saasAiPolicy.ai_model || current.ai_model || DEFAULT_GEMINI_MODEL).trim()
                    : String(req.body?.aiModel || current.ai_model || DEFAULT_GEMINI_MODEL).trim())
                : String((modelLockedBySaas ? saasAiPolicy.ai_model : current.ai_model) || DEFAULT_GEMINI_MODEL).trim();
            const provider = isMaster
                ? (modelLockedBySaas
                    ? (ALLOWED_AI_PROVIDERS.has(saasAiPolicy.ai_provider) ? saasAiPolicy.ai_provider : inferAiProvider(model, current.ai_provider))
                    : (ALLOWED_AI_PROVIDERS.has(req.body?.aiProvider) ? req.body.aiProvider : inferAiProvider(model, current.ai_provider || 'gemini')))
                : (modelLockedBySaas
                    ? (ALLOWED_AI_PROVIDERS.has(saasAiPolicy.ai_provider) ? saasAiPolicy.ai_provider : inferAiProvider(model, current.ai_provider))
                    : (current.ai_provider || inferAiProvider(model, 'gemini')));
            const rawInputKey = (isMaster && !modelLockedBySaas) ? String(req.body?.aiApiKey || '').trim() : '';
            const apiKey = rawInputKey || resolveAiApiKeyMeta(provider, current.ai_api_key_enc).apiKey;
            const customEndpoint = provider === 'custom'
                ? validateAiEndpoint((isMaster ? req.body?.aiCustomEndpoint : '') || current.ai_custom_endpoint || '')
                : '';

            if (!apiKey && provider !== 'custom') {
                return res.status(400).json({ error: isMaster ? 'Ingresa la API Key del proveedor de IA para probar' : 'El servicio de Inteligencia Artificial aún no ha sido activado' });
            }
            if (provider === 'custom' && !customEndpoint) {
                return res.status(400).json({ error: 'Ingresa la URL del endpoint de IA personalizado' });
            }

            const startedAt = Date.now();
            let replyText = '';

            if (provider === 'gemini') {
                const r = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
                    {
                        contents: [{ parts: [{ text: 'Responde únicamente con la palabra: OK' }] }],
                        generationConfig: { maxOutputTokens: 16, temperature: 0 },
                    },
                    {
                        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                        timeout: 12000,
                        maxRedirects: 0,
                        validateStatus: () => true,
                    }
                );
                if (r.status < 200 || r.status >= 300) {
                    const msg = r.data?.error?.message || `Estado ${r.status}`;
                    return res.status(400).json({ error: `Gemini respondió error: ${msg}` });
                }
                const metaUsage = r.data?.usageMetadata || {};
                if (saasAiPolicy?.managed && (metaUsage.promptTokenCount || metaUsage.candidatesTokenCount)) {
                    reportAiUsage({
                        conversationId: 'connection-test',
                        model,
                        inputTokens: Number(metaUsage.promptTokenCount || 0),
                        outputTokens: Number(metaUsage.candidatesTokenCount || 0) + Number(metaUsage.thoughtsTokenCount || 0),
                        messagesCount: 1,
                    }).catch(() => {});
                }
                replyText = r.data?.candidates?.[0]?.content?.parts?.[0]?.text || 'OK';
            } else {
                const baseUrl = provider === 'openai'
                    ? 'https://api.openai.com/v1'
                    : provider === 'deepseek'
                        ? 'https://api.deepseek.com'
                        : customEndpoint;
                const headers = { 'Content-Type': 'application/json' };
                if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

                const r = await axios.post(
                    `${baseUrl}/chat/completions`,
                    {
                        model,
                        messages: [{ role: 'user', content: 'Responde únicamente con la palabra: OK' }],
                        max_tokens: 16,
                        temperature: 0,
                    },
                    {
                        headers,
                        timeout: 12000,
                        maxRedirects: 0,
                        validateStatus: () => true,
                    }
                );
                if (r.status < 200 || r.status >= 300) {
                    const msg = r.data?.error?.message || `Estado ${r.status}`;
                    return res.status(400).json({ error: `El proveedor de IA respondió error: ${msg}` });
                }
                const usageObj = r.data?.usage || {};
                if (saasAiPolicy?.managed && (usageObj.prompt_tokens || usageObj.completion_tokens)) {
                    reportAiUsage({
                        conversationId: 'connection-test',
                        model,
                        inputTokens: Number(usageObj.prompt_tokens || 0),
                        cachedInputTokens: Number(usageObj.prompt_cache_hit_tokens || usageObj.prompt_tokens_details?.cached_tokens || 0),
                        outputTokens: Number(usageObj.completion_tokens || 0),
                        messagesCount: 1,
                    }).catch(() => {});
                }
                replyText = r.data?.choices?.[0]?.message?.content || 'OK';
            }

            if (isMaster && req.body?.autoSave) {
                const encKey = String(req.body?.aiApiKey || '').trim()
                    ? encryptSecret(String(req.body.aiApiKey).trim())
                    : current.ai_api_key_enc;
                await runAsync(
                    `UPDATE crm_whatsapp_config SET
                        ai_provider = ?, ai_model = ?, ai_api_key_enc = ?, ai_custom_endpoint = ?,
                        updated_at = CURRENT_TIMESTAMP
                     WHERE id = 'default'`,
                    [provider, model, encKey, customEndpoint || null]
                );
            }

            const updated = await ensureConfigRow();
            return res.json({
                success: true,
                message: isMaster
                    ? `Conexión con ${provider.toUpperCase()} (${model}) exitosa en ${Date.now() - startedAt} ms`
                    : `Motor de Inteligencia Artificial operativo (${Date.now() - startedAt} ms)`,
                sampleReply: String(replyText).trim().slice(0, 40),
                data: (isMaster && req.body?.autoSave) ? sanitizeConfigForClient(updated, req, saasAiPolicy, true) : undefined,
            });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'No se pudo contactar al servicio de IA' });
        }
    });

    // ============================================================
    // 4. META MESSAGE TEMPLATES SYNC
    // ============================================================
    router.get('/templates', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmTemplates'), async (_req, res) => {
        try {
            const rows = await allAsync('SELECT * FROM crm_templates ORDER BY name ASC');
            return res.json({ success: true, data: rows });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando plantillas sincronizadas' });
        }
    });

    router.post('/templates/sync', verifyToken, requireRole(['admin']), checkFeature('aiCrmTemplates'), async (req, res) => {
        try {
            const current = await ensureConfigRow();
            const wabaId = String(req.body?.wabaId || current.waba_id || '').trim();
            const rawToken = decryptSecret(current.access_token_enc);

            if (!wabaId || !rawToken) {
                return res.status(400).json({ error: 'Configura primero el WABA ID y el Token permanente de Meta' });
            }
            if (!/^[0-9]{5,30}$/.test(wabaId)) {
                return res.status(400).json({ error: 'WABA ID inválido' });
            }

            const metaRes = await axios.get(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
                {
                    params: { fields: 'id,name,category,language,status,components', limit: 50 },
                    headers: { Authorization: `Bearer ${rawToken}` },
                    timeout: 12000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                }
            );

            if (metaRes.status < 200 || metaRes.status >= 300) {
                const metaErr = metaRes.data?.error?.message || `Estado ${metaRes.status}`;
                return res.status(400).json({ error: `Error sincronizando plantillas de Meta: ${metaErr}` });
            }

            const templates = Array.isArray(metaRes.data?.data) ? metaRes.data.data : [];
            await runAsync('DELETE FROM crm_templates');
            for (const tpl of templates) {
                const bodyComp = (tpl.components || []).find((c) => c.type === 'BODY');
                await runAsync(
                    `INSERT INTO crm_templates (id, meta_template_id, name, category, language, status, body_text, components_json, synced_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                    [
                        crypto.randomUUID(),
                        tpl.id || null,
                        tpl.name || 'sin_nombre',
                        tpl.category || 'UTILITY',
                        tpl.language || 'es',
                        tpl.status || 'PENDING',
                        bodyComp?.text || '',
                        JSON.stringify(tpl.components || []),
                    ]
                );
            }

            const rows = await allAsync('SELECT * FROM crm_templates ORDER BY name ASC');
            return res.json({
                success: true,
                message: `${rows.length} plantilla(s) sincronizada(s) desde Meta`,
                data: rows,
            });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Error de red sincronizando plantillas' });
        }
    });

    const RECOMMENDED_UTILITY_TEMPLATES = [
        {
            name: 'actualizacion_pedido',
            category: 'UTILITY',
            language: 'es_CO',
            bodyText: 'Hola {{1}}, te informamos que tu pedido #{{2}} ahora se encuentra en estado: *{{3}}*. Gracias por tu compra.',
            examples: ['Daniel', 'PG12', 'En Preparación'],
        },
        {
            name: 'pedido_en_camino',
            category: 'UTILITY',
            language: 'es_CO',
            bodyText: 'Hola {{1}}, buenas noticias: tu pedido #{{2}} pasó a *{{3}}* y ya va hacia tu ubicación.',
            examples: ['Daniel', 'PG12', 'En Ruta'],
        },
        {
            name: 'seguimiento_atencion',
            category: 'UTILITY',
            language: 'es_CO',
            bodyText: 'Hola {{1}}, te escribimos de {{2}} para dar continuidad a tu solicitud pendiente. Responde este mensaje cuando estés listo para continuar.',
            examples: ['Daniel', 'Restaurante Demo'],
        },
    ];

    function buildAndValidateMetaTemplate(input, isEdit = false) {
        const name = String(input?.name || '').trim();
        const category = String(input?.category || 'UTILITY').trim().toUpperCase();
        const language = String(input?.language || 'es_CO').trim();
        const headerText = String(input?.headerText || '').trim();
        const bodyText = String(input?.bodyText || '').trim();
        const footerText = String(input?.footerText || '').trim();
        const headerExample = String(input?.headerExample || '').trim();
        const rawExamples = Array.isArray(input?.bodyExamples)
            ? input.bodyExamples
            : Array.isArray(input?.examples)
                ? input.examples
                : [];

        if (!isEdit) {
            if (!/^[a-z0-9_]{1,512}$/.test(name)) {
                return { ok: false, error: 'El nombre debe contener solo minúsculas, números y guión bajo (_), sin espacios ni tildes.' };
            }
            if (!['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(category)) {
                return { ok: false, error: 'Categoría inválida (usa UTILITY, MARKETING o AUTHENTICATION).' };
            }
            if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) {
                return { ok: false, error: 'Idioma inválido (ej: es, es_CO, es_MX, en_US).' };
            }
        }
        if (headerText.length > 60) return { ok: false, error: 'El encabezado no puede superar 60 caracteres.' };
        if (/[\r\n]/.test(headerText)) return { ok: false, error: 'El encabezado debe estar en una sola línea.' };
        const headerVars = [...headerText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
        if (headerVars.length > 1 || (headerVars.length === 1 && headerVars[0] !== 1)) {
            return { ok: false, error: 'El encabezado admite máximo una variable: {{1}}.' };
        }
        if (headerVars.length === 1 && !headerExample) {
            return { ok: false, error: 'Indica un valor de ejemplo para la variable {{1}} del encabezado.' };
        }
        if (bodyText.length < 1 || bodyText.length > 1024) {
            return { ok: false, error: 'El cuerpo del mensaje es obligatorio y debe tener máximo 1024 caracteres.' };
        }
        if (/^\{\{\s*\d+\s*\}\}/.test(bodyText) || /\{\{\s*\d+\s*\}\}\s*[.!?]?$/.test(bodyText)) {
            return { ok: false, error: 'Meta rechaza plantillas cuyo cuerpo inicia o termina directamente con una variable {{n}}.' };
        }
        if (/\}\}\s*\{\{/.test(bodyText)) {
            return { ok: false, error: 'No puedes colocar dos variables pegadas (ej: {{1}} {{2}}); añade texto entre ellas.' };
        }
        const bodyVarNums = [...bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
        const uniqueSorted = [...new Set(bodyVarNums)].sort((a, b) => a - b);
        for (let i = 0; i < uniqueSorted.length; i++) {
            if (uniqueSorted[i] !== i + 1) {
                return { ok: false, error: `Las variables del cuerpo deben ser secuenciales empezando en {{1}} (falta {{${i + 1}}}).` };
            }
        }
        const bodyExamples = [];
        for (let i = 0; i < uniqueSorted.length; i++) {
            const ex = String(rawExamples[i] ?? '').trim();
            if (!ex) return { ok: false, error: `Debes escribir un ejemplo real para la variable {{${i + 1}}}.` };
            bodyExamples.push(ex.slice(0, 120));
        }
        if (footerText.length > 60) return { ok: false, error: 'El pie de página no puede superar 60 caracteres.' };
        if (/\{\{/.test(footerText)) return { ok: false, error: 'Meta no permite variables {{n}} en el pie de página.' };

        const components = [];
        if (headerText) {
            const hComp = { type: 'HEADER', format: 'TEXT', text: headerText };
            if (headerVars.length === 1) hComp.example = { header_text: [headerExample.slice(0, 60)] };
            components.push(hComp);
        }
        const bComp = { type: 'BODY', text: bodyText };
        if (bodyExamples.length > 0) bComp.example = { body_text: [bodyExamples] };
        components.push(bComp);
        if (footerText) components.push({ type: 'FOOTER', text: footerText });
        return { ok: true, name, category, language, headerText, bodyText, footerText, components };
    }

    router.post('/templates', verifyToken, requireRole(['admin']), checkFeature('aiCrmTemplates'), async (req, res) => {
        try {
            const current = await ensureConfigRow();
            const wabaId = String(current.waba_id || '').trim();
            const rawToken = decryptSecret(current.access_token_enc);
            if (!wabaId || !rawToken) return res.status(400).json({ error: 'Conecta primero tu línea de WhatsApp (WABA ID y Token activos).' });
            if (!/^[0-9]{5,30}$/.test(wabaId)) return res.status(400).json({ error: 'WABA ID inválido' });
            const parsed = buildAndValidateMetaTemplate(req.body, false);
            if (!parsed.ok) return res.status(400).json({ error: parsed.error });

            const metaRes = await axios.post(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
                { name: parsed.name, category: parsed.category, language: parsed.language, components: parsed.components },
                { headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' }, timeout: 15000, maxRedirects: 0, validateStatus: () => true }
            );
            if (metaRes.status < 200 || metaRes.status >= 300) {
                const metaErr = metaRes.data?.error?.error_user_msg || metaRes.data?.error?.message || `Estado ${metaRes.status}`;
                return res.status(400).json({ error: metaErr });
            }
            const id = crypto.randomUUID();
            const metaId = metaRes.data?.id ? String(metaRes.data.id) : null;
            const status = String(metaRes.data?.status || 'PENDING');
            await runAsync(
                `INSERT INTO crm_templates (id, meta_template_id, name, category, language, status, body_text, components_json, synced_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [id, metaId, parsed.name, parsed.category, parsed.language, status, parsed.bodyText, JSON.stringify(parsed.components)]
            );
            const saved = await getAsync('SELECT * FROM crm_templates WHERE id = ?', [id]);
            return res.status(201).json({ success: true, data: saved });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Error creando plantilla en Meta' });
        }
    });

    router.patch('/templates/:metaId', verifyToken, requireRole(['admin']), checkFeature('aiCrmTemplates'), async (req, res) => {
        try {
            const metaId = String(req.params.metaId || '').trim();
            if (!/^[0-9]{5,30}$/.test(metaId)) return res.status(400).json({ error: 'ID de plantilla Meta inválido' });
            const current = await ensureConfigRow();
            const rawToken = decryptSecret(current.access_token_enc);
            if (!rawToken) return res.status(400).json({ error: 'Conecta primero tu línea de WhatsApp.' });
            const parsed = buildAndValidateMetaTemplate(req.body, true);
            if (!parsed.ok) return res.status(400).json({ error: parsed.error });

            const metaRes = await axios.post(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(metaId)}`,
                { components: parsed.components },
                { headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' }, timeout: 15000, maxRedirects: 0, validateStatus: () => true }
            );
            if (metaRes.status < 200 || metaRes.status >= 300) {
                const metaErr = metaRes.data?.error?.error_user_msg || metaRes.data?.error?.message || `Estado ${metaRes.status}`;
                return res.status(400).json({ error: metaErr });
            }
            await runAsync(
                `UPDATE crm_templates SET body_text = ?, components_json = ?, status = 'PENDING', synced_at = CURRENT_TIMESTAMP WHERE meta_template_id = ? OR id = ?`,
                [parsed.bodyText, JSON.stringify(parsed.components), metaId, metaId]
            );
            const updated = await getAsync('SELECT * FROM crm_templates WHERE meta_template_id = ? OR id = ? LIMIT 1', [metaId, metaId]);
            return res.json({ success: true, data: updated });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Error editando plantilla en Meta' });
        }
    });

    router.post('/sync-contacts', verifyToken, requireRole(['admin']), checkFeature('aiCrmInbox'), async (_req, res) => {
        try {
            const current = await ensureConfigRow();
            const phoneNumberId = String(current.phone_number_id || '').trim();
            const rawToken = decryptSecret(current.access_token_enc);
            if (!phoneNumberId || !rawToken) return res.status(400).json({ error: 'Conecta primero tu número de WhatsApp en Conexión Meta.' });
            if (!/^[0-9]{5,30}$/.test(phoneNumberId)) return res.status(400).json({ error: 'Phone Number ID inválido' });

            const metaRes = await axios.post(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}/smb_app_data`,
                { messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' },
                { headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' }, timeout: 15000, maxRedirects: 0, validateStatus: () => true }
            );
            if (metaRes.status < 200 || metaRes.status >= 300) {
                const metaErr = metaRes.data?.error?.error_user_msg || metaRes.data?.error?.message || `Estado ${metaRes.status}`;
                return res.status(400).json({
                    error: `${metaErr} — Nota: Meta solo permite solicitar smb_app_state_sync en números en modo Coexistence (dentro de las primeras 24h tras la vinculación) y con el campo de webhook smb_app_state_sync suscrito.`,
                });
            }
            return res.json({
                success: true,
                requestId: metaRes.data?.request_id || null,
                message: 'Solicitud enviada a Meta. Los nombres de contactos llegarán vía webhook (smb_app_state_sync) si Coexistence está activo.',
            });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Error solicitando sincronización de contactos a Meta' });
        }
    });

    router.post('/templates/install-recommended', verifyToken, requireRole(['admin']), checkFeature('aiCrmTemplates'), async (req, res) => {
        try {
            const current = await ensureConfigRow();
            const wabaId = String(req.body?.wabaId || current.waba_id || '').trim();
            const rawToken = decryptSecret(current.access_token_enc);

            if (!wabaId || !rawToken) {
                return res.status(400).json({ error: 'Conecta primero tu línea de WhatsApp (WABA ID y Token activos) antes de instalar plantillas.' });
            }
            if (!/^[0-9]{5,30}$/.test(wabaId)) {
                return res.status(400).json({ error: 'WABA ID inválido' });
            }

            // Consultar plantillas existentes para no duplicar
            const existingRes = await axios.get(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
                {
                    params: { fields: 'id,name,language,status', limit: 100 },
                    headers: { Authorization: `Bearer ${rawToken}` },
                    timeout: 12000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                }
            );
            if (existingRes.status < 200 || existingRes.status >= 300) {
                const metaErr = existingRes.data?.error?.message || `Estado ${existingRes.status}`;
                return res.status(400).json({ error: `No se pudo consultar plantillas existentes en Meta: ${metaErr}` });
            }

            const existingKeys = new Set(
                (Array.isArray(existingRes.data?.data) ? existingRes.data.data : [])
                    .map((t) => `${String(t.name || '').trim()}::${String(t.language || '').trim()}`)
            );

            const created = [];
            const skipped = [];
            const errors = [];

            for (const tpl of RECOMMENDED_UTILITY_TEMPLATES) {
                const key = `${tpl.name}::${tpl.language}`;
                if (existingKeys.has(key)) {
                    skipped.push(tpl.name);
                    continue;
                }

                const createRes = await axios.post(
                    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
                    {
                        name: tpl.name,
                        category: 'UTILITY',
                        language: tpl.language,
                        components: [
                            {
                                type: 'BODY',
                                text: tpl.bodyText,
                                example: { body_text: [tpl.examples] },
                            },
                        ],
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${rawToken}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 15000,
                        maxRedirects: 0,
                        validateStatus: () => true,
                    }
                );

                if (createRes.status >= 200 && createRes.status < 300) {
                    created.push(tpl.name);
                } else {
                    const metaErr = createRes.data?.error?.error_user_msg
                        || createRes.data?.error?.message
                        || `HTTP ${createRes.status}`;
                    errors.push(`${tpl.name}: ${metaErr}`);
                }
            }

            // Re-sincronizar lista local con el estado real en Meta
            const syncRes = await axios.get(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
                {
                    params: { fields: 'id,name,category,language,status,components', limit: 50 },
                    headers: { Authorization: `Bearer ${rawToken}` },
                    timeout: 12000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                }
            );
            if (syncRes.status >= 200 && syncRes.status < 300) {
                const templates = Array.isArray(syncRes.data?.data) ? syncRes.data.data : [];
                await runAsync('DELETE FROM crm_templates');
                for (const tpl of templates) {
                    const bodyComp = (tpl.components || []).find((c) => c.type === 'BODY');
                    await runAsync(
                        `INSERT INTO crm_templates (id, meta_template_id, name, category, language, status, body_text, components_json, synced_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                        [
                            crypto.randomUUID(),
                            tpl.id || null,
                            tpl.name || 'sin_nombre',
                            tpl.category || 'UTILITY',
                            tpl.language || 'es',
                            tpl.status || 'PENDING',
                            bodyComp?.text || '',
                            JSON.stringify(tpl.components || []),
                        ]
                    );
                }
            }

            const rows = await allAsync('SELECT * FROM crm_templates ORDER BY name ASC');
            logAudit('CRM_RECOMMENDED_TEMPLATES_INSTALLED', req.user?.id || 'admin', req.ip, {
                wabaId,
                created,
                skipped,
                errors,
            });

            if (created.length === 0 && errors.length > 0) {
                return res.status(400).json({
                    error: `No se pudieron instalar las plantillas: ${errors.join(' | ')}`,
                    created,
                    skipped,
                    errors,
                    data: rows,
                });
            }

            const parts = [];
            if (created.length > 0) parts.push(`${created.length} creada(s) en revisión de Meta`);
            if (skipped.length > 0) parts.push(`${skipped.length} ya existía(n)`);
            if (errors.length > 0) parts.push(`${errors.length} con error`);

            return res.json({
                success: true,
                message: `Plantillas de utilidad: ${parts.join(', ')}.`,
                created,
                skipped,
                errors,
                data: rows,
            });
        } catch (err) {
            return res.status(502).json({ error: err.message || 'Error de red instalando plantillas en Meta' });
        }
    });

    // ============================================================
    // 5. PHASE 1: OMNICHANNEL INBOX, REPLY, TEMPLATES & SIMULATOR
    // ============================================================
    let fxCache = null;
    router.get('/fx-rate', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (_req, res) => {
        const now = Date.now();
        if (fxCache && now - fxCache.fetchedAt < 3600000) {
            return res.json({ success: true, data: fxCache });
        }
        try {
            const trmRes = await fetch(
                'https://www.datos.gov.co/resource/32sa-8pi3.json?$limit=1&$order=vigenciadesde%20DESC',
                { signal: AbortSignal.timeout(5000) }
            );
            if (trmRes.ok) {
                const arr = await trmRes.json();
                const rate = Number(arr?.[0]?.valor);
                if (Number.isFinite(rate) && rate > 500) {
                    fxCache = {
                        rate,
                        source: 'TRM oficial (Superfinanciera)',
                        updatedAt: String(arr?.[0]?.vigenciadesde || '').slice(0, 10) || new Date().toISOString().slice(0, 10),
                        fetchedAt: now,
                    };
                    return res.json({ success: true, data: fxCache });
                }
            }
        } catch (_) {}
        try {
            const erRes = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(5000) });
            if (erRes.ok) {
                const json = await erRes.json();
                const rate = Number(json?.rates?.COP);
                if (Number.isFinite(rate) && rate > 500) {
                    fxCache = {
                        rate,
                        source: 'ExchangeRate-API',
                        updatedAt: String(json?.time_last_update_utc || new Date().toISOString()).slice(0, 16),
                        fetchedAt: now,
                    };
                    return res.json({ success: true, data: fxCache });
                }
            }
        } catch (_) {}
        return res.status(502).json({ error: 'No se pudo consultar la tasa USD/COP en línea.' });
    });

    router.get('/metrics', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (_req, res) => {
        try {
            const metrics = await getCrmMetricsSummary();
            return res.json({ success: true, data: metrics });
        } catch (err) {
            return res.status(500).json({ error: 'Error calculando métricas del CRM' });
        }
    });

    router.get('/conversations', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const status = String(req.query.status || 'all').trim();
            const q = String(req.query.q || '').trim().toLowerCase();
            const limit = Math.max(10, Math.min(100, Number(req.query.limit) || 50));
            const offset = Math.max(0, Number(req.query.offset) || 0);

            const conditions = [];
            const params = [];

            if (status === 'opted_out') {
                conditions.push('c.opted_out = 1');
            } else if (status === 'muted') {
                conditions.push('COALESCE(c.ai_muted, 0) = 1');
            } else if (status && status !== 'all' && ALLOWED_CONV_MODES.has(status)) {
                conditions.push('c.status = ? AND COALESCE(c.opted_out, 0) = 0');
                params.push(status);
            }

            if (q) {
                conditions.push('(LOWER(COALESCE(c.customer_name, \'\')) LIKE ? OR c.wa_phone LIKE ? OR LOWER(COALESCE(c.last_message_preview, \'\')) LIKE ?)');
                const like = `%${q}%`;
                params.push(like, like, like);
            }

            const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
            const rows = await allAsync(
                `SELECT c.*,
                        cu.total_orders AS customer_total_orders,
                        cu.total_spent AS customer_total_spent,
                        cu.address AS customer_address,
                        CASE
                            WHEN COALESCE(c.is_simulated, 0) = 1
                              OR c.customer_name = 'Cliente Simulador'
                              OR EXISTS (SELECT 1 FROM crm_messages m WHERE m.conversation_id = c.id AND m.wa_message_id LIKE 'sim_%' LIMIT 1)
                            THEN 1 ELSE 0
                        END AS is_simulated_calc
                 FROM crm_conversations c
                 LEFT JOIN customers cu ON cu.phone = c.customer_id
                 ${whereClause}
                 ORDER BY datetime(COALESCE(c.last_message_at, c.last_customer_msg_at, c.created_at)) DESC, COALESCE(c.unread_count, 0) DESC
                 LIMIT ? OFFSET ?`,
                [...params, limit + 1, offset]
            );

            const hasMore = rows.length > limit;
            const pageRows = hasMore ? rows.slice(0, limit) : rows;
            const data = pageRows.map((row) => ({
                ...row,
                optedOut: Boolean(row.opted_out),
                aiMuted: Boolean(row.ai_muted),
                isSimulated: Boolean(row.is_simulated_calc),
                within24h: isWithin24Hours(row.last_customer_msg_at),
                humanRequested: Boolean(row.human_requested_at),
            }));

            return res.json({
                success: true,
                data,
                hasMore,
                nextOffset: offset + pageRows.length,
            });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando conversaciones del CRM' });
        }
    });

    router.get('/conversations/:id/messages', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const limit = Math.max(10, Math.min(200, Number(req.query.limit) || 80));
            const beforeRowId = Number(req.query.beforeRowId || 0);
            const isLoadingOlder = Number.isInteger(beforeRowId) && beforeRowId > 0;

            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const simulated = await isSimulatedConversation(conv);
            if (!isLoadingOlder && (conv.unread_count > 0 || conv.human_requested_at)) {
                await runAsync('UPDATE crm_conversations SET unread_count = 0, human_requested_at = NULL WHERE id = ?', [id]);
                conv.unread_count = 0;
                conv.human_requested_at = null;
                if (io) {
                    io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', {
                        ...conv,
                        optedOut: Boolean(conv.opted_out),
                        aiMuted: Boolean(conv.ai_muted),
                        isSimulated: simulated,
                        within24h: isWithin24Hours(conv.last_customer_msg_at),
                        humanRequested: false,
                    });
                }
            }

            const msgSql = isLoadingOlder
                ? `SELECT rowid AS _rowid, * FROM crm_messages WHERE conversation_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`
                : `SELECT rowid AS _rowid, * FROM crm_messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?`;
            const msgParams = isLoadingOlder ? [id, beforeRowId, limit + 1] : [id, limit + 1];

            const [rawMessages, customer, recentOrders] = await Promise.all([
                allAsync(msgSql, msgParams),
                isLoadingOlder ? Promise.resolve(null) : matchCustomerByPhone(conv.wa_phone),
                isLoadingOlder ? Promise.resolve([]) : getRecentCustomerOrders(conv.wa_phone),
            ]);

            const hasMore = rawMessages.length > limit;
            const pageMessages = (hasMore ? rawMessages.slice(0, limit) : rawMessages).reverse();
            const oldestRowId = pageMessages.length > 0 ? Number(pageMessages[0]._rowid || 0) : 0;

            return res.json({
                success: true,
                conversation: {
                    ...conv,
                    optedOut: Boolean(conv.opted_out),
                    aiMuted: Boolean(conv.ai_muted),
                    isSimulated: simulated,
                    within24h: isWithin24Hours(conv.last_customer_msg_at),
                    humanRequested: Boolean(conv.human_requested_at),
                },
                customer,
                recentOrders,
                messages: pageMessages,
                hasMore,
                oldestRowId,
            });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando historial de mensajes' });
        }
    });

    router.post('/conversations/:id/messages', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const content = String(req.body?.content || '').trim();
            const asCustomer = Boolean(req.body?.asCustomer);
            const clientReqId = String(req.body?.clientRequestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
            if (!content) {
                return res.status(400).json({ error: 'Escribe un mensaje antes de enviar' });
            }

            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const simulated = await isSimulatedConversation(conv);

            if (simulated) {
                const configRow = await ensureConfigRow();
                if (asCustomer) {
                    const inbound = await saveAndEmitMessage({
                        conversationId: conv.id,
                        waMessageId: `sim_in_${clientReqId || crypto.randomUUID()}`,
                        direction: 'inbound',
                        senderType: 'customer',
                        messageType: 'text',
                        content,
                        status: 'received',
                        isCustomerMessage: true,
                        io,
                    });
                    if (inbound.duplicated) {
                        const latestConv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [conv.id]);
                        return res.json({
                            success: true,
                            simulated: true,
                            duplicated: true,
                            messages: [],
                            conversation: {
                                ...latestConv,
                                optedOut: Boolean(latestConv?.opted_out),
                                isSimulated: true,
                                within24h: true,
                                humanRequested: Boolean(latestConv?.human_requested_at),
                            },
                        });
                    }
                    await runAsync('UPDATE crm_conversations SET unread_count = 0 WHERE id = ?', [conv.id]);

                    const freshConv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [conv.id]);
                    const result = await evaluateAndGenerateBotReply({
                        configRow,
                        conversation: freshConv,
                        incomingText: content,
                        skipMetaSend: true,
                        io,
                    });

                    const createdMessages = [inbound.message].filter(Boolean);
                    let latestConv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [conv.id]);

                    if (result.reply) {
                        const outbound = await saveAndEmitMessage({
                            conversationId: conv.id,
                            waMessageId: `sim_out_${crypto.randomUUID()}`,
                            direction: 'outbound',
                            senderType: 'bot',
                            messageType: 'text',
                            content: result.reply,
                            status: 'simulated',
                            isCustomerMessage: false,
                            io,
                        });
                        if (outbound.message) createdMessages.push(outbound.message);
                        latestConv = outbound.conversation || latestConv;
                    }

                    const enrichedConv = {
                        ...latestConv,
                        optedOut: Boolean(latestConv?.opted_out),
                        isSimulated: true,
                        within24h: true,
                        humanRequested: Boolean(latestConv?.human_requested_at),
                    };
                    if (io) io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', enrichedConv);

                    return res.json({
                        success: true,
                        simulated: true,
                        action: result.action,
                        reason: result.reason || null,
                        messages: createdMessages,
                        message: createdMessages[createdMessages.length - 1] || null,
                        conversation: enrichedConv,
                    });
                }

                // Simulated human operator reply (local sandbox, no Meta call)
                const mins = Math.max(5, Number(configRow.human_handoff_minutes) || 45);
                const handoffUntil = new Date(Date.now() + mins * 60 * 1000).toISOString();
                await runAsync(
                    `UPDATE crm_conversations
                     SET status = 'human', assigned_user_id = ?, human_handoff_until = ?, human_requested_at = NULL, unread_count = 0, is_simulated = 1, updated_at = CURRENT_TIMESTAMP
                     WHERE id = ?`,
                    [req.user?.id || null, handoffUntil, id]
                );
                const saved = await saveAndEmitMessage({
                    conversationId: conv.id,
                    waMessageId: `sim_human_${crypto.randomUUID()}`,
                    direction: 'outbound',
                    senderType: 'human',
                    messageType: 'text',
                    content,
                    status: 'simulated',
                    isCustomerMessage: false,
                    io,
                });
                return res.json({
                    success: true,
                    simulated: true,
                    message: saved.message,
                    messages: saved.message ? [saved.message] : [],
                    conversation: {
                        ...saved.conversation,
                        optedOut: Boolean(saved.conversation?.opted_out),
                        isSimulated: true,
                        within24h: true,
                        humanRequested: false,
                    },
                });
            }

            if (conv.opted_out) {
                return res.status(400).json({ error: 'Este cliente solicitó no recibir más mensajes automáticos o comerciales (Opt-Out).' });
            }
            if (!isWithin24Hours(conv.last_customer_msg_at)) {
                return res.status(400).json({
                    error: 'Han pasado más de 24 horas desde el último mensaje del cliente. Por política de Meta debes enviar una Plantilla Aprobada.',
                    code: 'WINDOW_24H_EXPIRED',
                });
            }

            const configRow = await ensureConfigRow();
            const mins = Math.max(5, Number(configRow.human_handoff_minutes) || 45);
            const handoffUntil = new Date(Date.now() + mins * 60 * 1000).toISOString();

            await runAsync(
                `UPDATE crm_conversations
                 SET status = 'human', assigned_user_id = ?, human_handoff_until = ?, human_requested_at = NULL, unread_count = 0, updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [req.user?.id || null, handoffUntil, id]
            );

            const updatedConv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            const saved = await sendAndRecordOutboundText({
                configRow,
                conversation: updatedConv,
                content,
                senderType: 'human',
                io,
            });

            return res.json({
                success: true,
                message: saved.message,
                conversation: {
                    ...saved.conversation,
                    optedOut: Boolean(saved.conversation?.opted_out),
                    isSimulated: false,
                    within24h: isWithin24Hours(saved.conversation?.last_customer_msg_at),
                    humanRequested: false,
                },
            });
        } catch (err) {
            return res.status(400).json({ error: err.message || 'No se pudo enviar el mensaje por Meta Cloud API' });
        }
    });

    async function emitConversationSyncAfterDelete(convId, { clearedAll = false, deletedIds = [] } = {}) {
        const latest = clearedAll
            ? null
            : await getAsync(
                `SELECT content, template_name, message_type, created_at
                 FROM crm_messages
                 WHERE conversation_id = ?
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 1`,
                [convId]
            );

        if (latest) {
            const preview = String(latest.content || latest.template_name || `[${latest.message_type || 'text'}]`)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 120);
            await runAsync(
                `UPDATE crm_conversations
                 SET last_message_preview = ?,
                     last_message_at = ?,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [preview, latest.created_at || null, convId]
            );
        } else {
            await runAsync(
                `UPDATE crm_conversations
                 SET last_message_preview = '',
                     unread_count = 0,
                     pending_proof_path = NULL,
                     ${clearedAll ? 'human_requested_at = NULL,' : ''}
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [convId]
            );
        }

        const updatedConv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [convId]);
        if (!updatedConv) return null;

        const simulated = await isSimulatedConversation(updatedConv);
        const enriched = {
            ...updatedConv,
            optedOut: Boolean(updatedConv.opted_out),
            isSimulated: simulated,
            within24h: isWithin24Hours(updatedConv.last_customer_msg_at),
            humanRequested: Boolean(updatedConv.human_requested_at),
        };

        if (io) {
            io.to(CRM_INBOX_ROOMS).emit('crm_messages_deleted', {
                conversationId: convId,
                clearedAll,
                deletedIds,
            });
            io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', enriched);
        }

        return enriched;
    }

    router.delete('/conversations/:id/messages', verifyToken, requireRole(['admin']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const delRes = await runAsync('DELETE FROM crm_messages WHERE conversation_id = ?', [id]);
            const enriched = await emitConversationSyncAfterDelete(id, { clearedAll: true, deletedIds: [] });

            logAudit('CRM_CHAT_CLEARED', req.user?.id || 'admin', req.ip, {
                conversationId: id,
                deletedCount: delRes?.changes || 0,
                userName: req.user?.name,
            });
            return res.json({
                success: true,
                deletedCount: delRes?.changes || 0,
                conversation: enriched,
            });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo vaciar el historial de mensajes' });
        }
    });

    router.post('/conversations/:id/messages/delete', verifyToken, requireRole(['admin']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const rawIds = Array.isArray(req.body?.messageIds) ? req.body.messageIds : [];
            const cleanIds = [...new Set(rawIds.map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 250);

            if (cleanIds.length === 0) {
                return res.status(400).json({ error: 'Selecciona al menos un mensaje para eliminar' });
            }

            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const placeholders = cleanIds.map(() => '?').join(', ');
            const delRes = await runAsync(
                `DELETE FROM crm_messages WHERE conversation_id = ? AND id IN (${placeholders})`,
                [id, ...cleanIds]
            );
            const enriched = await emitConversationSyncAfterDelete(id, { clearedAll: false, deletedIds: cleanIds });

            logAudit('CRM_MESSAGES_DELETED', req.user?.id || 'admin', req.ip, {
                conversationId: id,
                deletedCount: delRes?.changes || 0,
                userName: req.user?.name,
            });
            return res.json({
                success: true,
                deletedCount: delRes?.changes || 0,
                conversation: enriched,
            });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudieron eliminar los mensajes seleccionados' });
        }
    });

    router.delete('/conversations/:id', verifyToken, requireRole(['admin']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }
            if (!(await isSimulatedConversation(conv))) {
                return res.status(400).json({ error: 'Solo se pueden eliminar conversaciones de simulación local' });
            }
            await runAsync('DELETE FROM crm_messages WHERE conversation_id = ?', [id]);
            await runAsync('DELETE FROM crm_conversations WHERE id = ?', [id]);
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo eliminar la conversación simulada' });
        }
    });

    router.post('/conversations/:id/template', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), checkFeature('aiCrmTemplates'), async (req, res) => {
        try {
            const { id } = req.params;
            const templateName = String(req.body?.templateName || '').trim();
            const languageCode = String(req.body?.languageCode || 'es').trim();
            const bodyParams = Array.isArray(req.body?.bodyParams) ? req.body.bodyParams : [];

            if (!templateName) {
                return res.status(400).json({ error: 'Selecciona una plantilla aprobada de Meta' });
            }

            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }
            if (conv.opted_out) {
                return res.status(400).json({ error: 'Este cliente solicitó Opt-Out y no debe recibir plantillas' });
            }

            const tpl = await getAsync('SELECT * FROM crm_templates WHERE name = ? AND language = ?', [templateName, languageCode]);
            const varMatches = [...String(tpl?.body_text || '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])).filter((n) => n > 0);
            const expectedParamCount = varMatches.length > 0 ? Math.max(...varMatches) : 0;
            const normalizedParams = Array.from({ length: expectedParamCount > 0 ? expectedParamCount : bodyParams.length }, (_, idx) =>
                String(bodyParams[idx] ?? '').trim()
            );
            if (expectedParamCount > 0 && normalizedParams.some((v) => !v)) {
                return res.status(400).json({
                    error: `Esta plantilla requiere ${expectedParamCount} variable(s) ({{1}}..{{${expectedParamCount}}}). Completa todos los campos antes de enviar.`,
                });
            }

            const configRow = await ensureConfigRow();

            let waMessageId = null;
            let status = 'sent';
            let errorMessage = null;

            try {
                const sent = await sendWhatsAppTemplate(configRow, conv.wa_phone, templateName, languageCode, normalizedParams);
                waMessageId = sent.waMessageId;
            } catch (err) {
                status = 'failed';
                errorMessage = err.message || 'Error enviando plantilla por Meta';
            }

            const renderedBody = tpl?.body_text
                ? tpl.body_text.replace(/\{\{(\d+)\}\}/g, (_, n) => String(normalizedParams[Number(n) - 1] ?? `{{${n}}}`))
                : `[Plantilla Meta: ${templateName}]`;

            const saved = await saveAndEmitMessage({
                conversationId: conv.id,
                waMessageId,
                direction: 'outbound',
                senderType: 'human',
                messageType: 'template',
                content: renderedBody,
                templateName,
                status,
                errorMessage,
                isCustomerMessage: false,
                io,
            });

            if (status === 'failed') {
                return res.status(400).json({ error: errorMessage, message: saved.message });
            }

            return res.json({
                success: true,
                message: saved.message,
                conversation: {
                    ...saved.conversation,
                    optedOut: Boolean(saved.conversation?.opted_out),
                    within24h: isWithin24Hours(saved.conversation?.last_customer_msg_at),
                },
            });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error enviando plantilla de Meta' });
        }
    });

    router.patch('/conversations/:id/mode', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const nextStatus = String(req.body?.status || '').trim();
            const resetOptOut = Boolean(req.body?.resetOptOut);

            if (!ALLOWED_CONV_MODES.has(nextStatus)) {
                return res.status(400).json({ error: 'Estado de conversación inválido (usa bot, human o closed)' });
            }

            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const configRow = await ensureConfigRow();
            const mins = Math.max(5, Number(configRow.human_handoff_minutes) || 45);
            const handoffUntil = nextStatus === 'human'
                ? new Date(Date.now() + mins * 60 * 1000).toISOString()
                : null;

            await runAsync(
                `UPDATE crm_conversations
                 SET status = ?,
                     human_handoff_until = ?,
                     human_requested_at = NULL,
                     opted_out = CASE WHEN ? = 1 THEN 0 ELSE opted_out END,
                     opted_out_at = CASE WHEN ? = 1 THEN NULL ELSE opted_out_at END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = ?`,
                [nextStatus, handoffUntil, resetOptOut ? 1 : 0, resetOptOut ? 1 : 0, id]
            );

            const updated = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            const enriched = {
                ...updated,
                optedOut: Boolean(updated.opted_out),
                aiMuted: Boolean(updated.ai_muted),
                isSimulated: await isSimulatedConversation(updated),
                within24h: isWithin24Hours(updated.last_customer_msg_at),
                humanRequested: false,
            };
            if (io) io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', enriched);

            return res.json({ success: true, conversation: enriched });
        } catch (err) {
            return res.status(500).json({ error: 'Error actualizando modo de conversación' });
        }
    });

    router.patch('/conversations/:id/mute', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) {
                return res.status(404).json({ error: 'Conversación no encontrada' });
            }

            const nextMuted = req.body?.muted !== undefined ? (req.body.muted ? 1 : 0) : (conv.ai_muted ? 0 : 1);
            await runAsync(
                `UPDATE crm_conversations SET ai_muted = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                [nextMuted, id]
            );

            const updated = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            const enriched = {
                ...updated,
                optedOut: Boolean(updated.opted_out),
                aiMuted: Boolean(updated.ai_muted),
                isSimulated: await isSimulatedConversation(updated),
                within24h: isWithin24Hours(updated.last_customer_msg_at),
                humanRequested: Boolean(updated.human_requested_at),
            };
            if (io) io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', enriched);

            return res.json({ success: true, conversation: enriched });
        } catch (err) {
            return res.status(500).json({ error: 'Error actualizando silencio de IA en la conversación' });
        }
    });

    router.patch('/conversations/:id/name', verifyToken, requireRole(['admin', 'cajero']), checkFeature('aiCrmInbox'), async (req, res) => {
        try {
            const { id } = req.params;
            const conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            if (!conv) return res.status(404).json({ error: 'Conversación no encontrada' });
            const cleanName = sanitizeContactDisplayName(req.body?.name);
            if (cleanName.length < 2) return res.status(400).json({ error: 'Ingresa un nombre válido (mínimo 2 caracteres).' });

            const isSim = await isSimulatedConversation(conv);
            if (!isSim) {
                await upsertSyncedContactName(conv.wa_phone, cleanName, 'manual', io);
                if (conv.customer_id) {
                    await runAsync('UPDATE customers SET name = ? WHERE phone = ?', [cleanName, conv.customer_id]).catch(() => {});
                }
            } else {
                await runAsync('UPDATE crm_conversations SET customer_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [cleanName, id]);
            }

            const updated = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [id]);
            const enriched = {
                ...updated,
                optedOut: Boolean(updated.opted_out),
                aiMuted: Boolean(updated.ai_muted),
                isSimulated: isSim,
                within24h: isWithin24Hours(updated.last_customer_msg_at),
                humanRequested: Boolean(updated.human_requested_at),
            };
            if (io) io.to(CRM_INBOX_ROOMS).emit('crm_conversation_updated', enriched);
            return res.json({ success: true, conversation: enriched, customerName: cleanName });
        } catch (err) {
            return res.status(500).json({ error: 'Error actualizando nombre del contacto' });
        }
    });

    router.get('/context-preview', verifyToken, requireRole(['admin']), checkFeature('aiCrmBot'), async (req, res) => {
        try {
            const phone = normalizePhone(req.query.phone || '');
            const ctx = await buildRestaurantContext(phone);
            return res.json({ success: true, contextText: ctx.contextText });
        } catch (err) {
            return res.status(500).json({ error: 'Error generando contexto en tiempo real' });
        }
    });

    router.post('/simulator', verifyToken, requireRole(['admin']), checkFeature('aiCrmBot'), async (req, res) => {
        try {
            const messageText = String(req.body?.message || '').trim();
            const phone = normalizePhone(req.body?.phone || '573000000000') || '573000000000';
            const saveToInbox = Boolean(req.body?.saveToInbox);
            const clientReqId = String(req.body?.clientRequestId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);

            if (!messageText) {
                return res.status(400).json({ error: 'Escribe un mensaje de cliente para simular' });
            }

            const configRow = await ensureConfigRow();
            let conv;

            if (saveToInbox) {
                conv = await getOrCreateConversation(phone, 'Cliente Simulador', true);
                const inbound = await saveAndEmitMessage({
                    conversationId: conv.id,
                    waMessageId: `sim_in_${clientReqId || crypto.randomUUID()}`,
                    direction: 'inbound',
                    senderType: 'customer',
                    messageType: 'text',
                    content: messageText,
                    status: 'received',
                    isCustomerMessage: true,
                    io,
                });
                if (inbound.duplicated) {
                    return res.json({
                        success: true,
                        action: 'duplicated',
                        reply: '',
                        conversationId: conv.id,
                    });
                }
                await runAsync('UPDATE crm_conversations SET unread_count = 0 WHERE id = ?', [conv.id]);
                conv = await getAsync('SELECT * FROM crm_conversations WHERE id = ?', [conv.id]);
            } else {
                conv = {
                    id: `sim_${phone}`,
                    wa_phone: phone,
                    status: 'bot',
                    opted_out: 0,
                    human_handoff_until: null,
                };
            }

            const result = await evaluateAndGenerateBotReply({
                configRow,
                conversation: conv,
                incomingText: messageText,
                skipMetaSend: true,
                io,
            });

            if (saveToInbox && result.reply) {
                await saveAndEmitMessage({
                    conversationId: conv.id,
                    waMessageId: `sim_out_${crypto.randomUUID()}`,
                    direction: 'outbound',
                    senderType: 'bot',
                    messageType: 'text',
                    content: result.reply,
                    status: 'simulated',
                    isCustomerMessage: false,
                    io,
                });
            }

            return res.json({
                success: true,
                action: result.action,
                reason: result.reason || null,
                reply: result.reply || '',
                createdOrder: result.createdOrder || null,
                createdReservation: result.createdReservation || null,
                conversationId: saveToInbox ? conv.id : null,
            });
        } catch (err) {
            return res.status(400).json({ error: err.message || 'No se pudo ejecutar la simulación de IA' });
        }
    });

    // ============================================================
    // 5B. POST-ORDER CUSTOMER REVIEWS MODERATION
    // ============================================================
    router.get('/reviews', verifyToken, requireRole(['admin', 'cajero', 'supervisor']), async (req, res) => {
        try {
            const rows = await allAsync(
                `SELECT id, order_id, customer_name, phone, rating, comment, source, published, created_at
                 FROM reviews
                 WHERE rating >= 4
                 ORDER BY datetime(created_at) DESC, id DESC
                 LIMIT 10`
            );
            return res.json({ success: true, data: rows || [] });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando reseñas de clientes' });
        }
    });

    router.patch('/reviews/:id', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!id) return res.status(400).json({ error: 'ID de reseña inválido' });
            const existing = await getAsync('SELECT * FROM reviews WHERE id = ?', [id]);
            if (!existing) return res.status(404).json({ error: 'Reseña no encontrada' });

            const published = req.body?.published !== undefined ? (req.body.published ? 1 : 0) : (existing.published ? 0 : 1);
            await runAsync('UPDATE reviews SET published = ? WHERE id = ?', [published, id]);
            const updated = await getAsync(
                'SELECT id, order_id, customer_name, phone, rating, comment, source, published, created_at FROM reviews WHERE id = ?',
                [id]
            );
            if (io) io.emit('public_reviews_updated');
            return res.json({ success: true, data: updated });
        } catch (err) {
            return res.status(500).json({ error: 'Error actualizando visibilidad de reseña' });
        }
    });

    router.delete('/reviews/:id', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!id) return res.status(400).json({ error: 'ID de reseña inválido' });
            const existing = await getAsync('SELECT id FROM reviews WHERE id = ?', [id]);
            if (!existing) return res.status(404).json({ error: 'Reseña no encontrada' });

            await runAsync('DELETE FROM reviews WHERE id = ?', [id]);
            if (io) io.emit('public_reviews_updated');
            return res.json({ success: true, message: 'Reseña eliminada' });
        } catch (err) {
            return res.status(500).json({ error: 'Error eliminando reseña' });
        }
    });

    // ============================================================
    // 6. EMBEDDED SIGNUP (Phase 2 — Tech Provider via app.digidan.co or local)
    // ============================================================
    router.get('/embedded-signup/config', verifyToken, requireRole(['admin']), checkFeature('aiCrmEmbeddedSignup'), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const row = await ensureConfigRow();
            const saasCfg = getSaasConfig();
            let remote = null;
            let saasConnected = false;
            let saasError = null;

            if (saasCfg.url && saasCfg.key) {
                try {
                    remote = await getWhatsAppEmbeddedConfigFromSaas();
                    saasConnected = Boolean(remote);
                } catch (err) {
                    saasError = isMaster
                        ? (err.response?.data?.error || err.message || 'No se pudo consultar app.digidan.co')
                        : 'Servicio de vinculación temporalmente no disponible';
                }
            }

            const metaAppId = String(remote?.metaAppId || row.meta_app_id || process.env.META_APP_ID || '').trim();
            const embeddedConfigId = String(remote?.embeddedConfigId || row.embedded_config_id || process.env.META_EMBEDDED_CONFIG_ID || '').trim();
            const graphVersion = String(remote?.graphVersion || GRAPH_VERSION).trim();
            const hasLocalSecret = Boolean(decryptSecret(row.app_secret_enc) || process.env.META_APP_SECRET);

            return res.json({
                success: true,
                data: {
                    mode: isMaster ? ((saasCfg.url && saasCfg.key) ? 'saas_hub' : 'standalone') : 'managed',
                    saasConnected: isMaster ? saasConnected : undefined,
                    saasError,
                    configured: remote ? Boolean(remote.configured) : Boolean(metaAppId && embeddedConfigId && hasLocalSecret),
                    metaAppId,
                    embeddedConfigId,
                    graphVersion,
                    centralWebhookUrl: isMaster ? (remote?.centralWebhookUrl || null) : null,
                    remoteBinding: isMaster ? (remote?.binding || null) : null,
                },
            });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando configuración Embedded Signup' });
        }
    });

    router.post('/embedded-signup/exchange', verifyToken, requireRole(['admin']), checkFeature('aiCrmEmbeddedSignup'), async (req, res) => {
        try {
            const code = String(req.body?.code || '').trim();
            const rawWabaId = String(req.body?.wabaId || '').trim();
            const rawPhoneId = String(req.body?.phoneNumberId || '').trim();
            const rawBusinessId = String(req.body?.businessId || '').trim();
            const redirectUri = String(req.body?.redirectUri || '').trim();
            const coexistenceMode = Boolean(req.body?.coexistenceMode);
            const pin = String(req.body?.pin || '').replace(/\D/g, '').slice(0, 6);

            if (!code) {
                return res.status(400).json({ error: 'Falta el código OAuth devuelto por Meta Embedded Signup.' });
            }

            const current = await ensureConfigRow();
            if (!current.dpa_accepted && !isSupportMasterUser(req.user)) {
                return res.status(403).json({
                    error: 'Debes aceptar primero el Acuerdo de Tratamiento de Datos (DPA) y Términos del Servicio antes de vincular WhatsApp.',
                    code: 'DPA_REQUIRED',
                });
            }
            const saasCfg = getSaasConfig();
            let result = null;

            if (saasCfg.url && saasCfg.key) {
                result = await exchangeWhatsAppEmbeddedCodeViaSaas({
                    code,
                    wabaId: rawWabaId,
                    phoneNumberId: rawPhoneId,
                    businessId: rawBusinessId,
                    redirectUri,
                    coexistenceMode,
                    pin: pin || undefined,
                });
            } else {
                // Standalone fallback using local App ID + App Secret
                const appId = String(current.meta_app_id || process.env.META_APP_ID || '').trim();
                const appSecret = decryptSecret(current.app_secret_enc) || String(process.env.META_APP_SECRET || '').trim();
                if (!appId || !appSecret) {
                    return res.status(400).json({
                        error: 'Configura SAAS_MANAGER_URL/SAAS_TENANT_KEY (app.digidan.co) o ingresa Meta App ID y App Secret locales.',
                    });
                }

                const tokenRes = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`, {
                    params: {
                        client_id: appId,
                        client_secret: appSecret,
                        code,
                        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
                    },
                    timeout: 12000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                });
                if (tokenRes.status < 200 || tokenRes.status >= 300 || !tokenRes.data?.access_token) {
                    return res.status(400).json({
                        error: tokenRes.data?.error?.message || `Meta oauth/access_token respondió HTTP ${tokenRes.status}`,
                    });
                }

                const accessToken = String(tokenRes.data.access_token).trim();
                let wabaId = rawWabaId;
                let phoneNumberId = rawPhoneId;

                if (!wabaId || !phoneNumberId) {
                    const debugRes = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/debug_token`, {
                        params: { input_token: accessToken, access_token: `${appId}|${appSecret}` },
                        timeout: 10000,
                        validateStatus: () => true,
                    });
                    const scopes = Array.isArray(debugRes.data?.data?.granular_scopes) ? debugRes.data.data.granular_scopes : [];
                    if (!wabaId) {
                        const mgmt = scopes.find((s) => s.scope === 'whatsapp_business_management' && Array.isArray(s.target_ids) && s.target_ids[0]);
                        if (mgmt) wabaId = String(mgmt.target_ids[0]);
                    }
                    if (wabaId && !phoneNumberId) {
                        const phonesRes = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/phone_numbers`, {
                            headers: { Authorization: `Bearer ${accessToken}` },
                            timeout: 10000,
                            validateStatus: () => true,
                        });
                        const firstPhone = Array.isArray(phonesRes.data?.data) ? phonesRes.data.data[0] : null;
                        if (firstPhone?.id) phoneNumberId = String(firstPhone.id);
                    }
                }

                if (!wabaId || !phoneNumberId) {
                    return res.status(400).json({ error: 'Meta autorizó la sesión pero no devolvió WABA ID o Phone Number ID.' });
                }

                let wabaSubscribed = false;
                try {
                    const subRes = await axios.post(
                        `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(wabaId)}/subscribed_apps`,
                        {},
                        { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10000, validateStatus: () => true }
                    );
                    wabaSubscribed = Boolean(subRes.status >= 200 && subRes.status < 300 && subRes.data?.success !== false);
                } catch (_) {}

                let phoneRegistered = false;
                let phoneRegisterMessage = '';
                if (!coexistenceMode) {
                    const regPin = pin || String(process.env.META_WA_REGISTER_PIN || '202601').replace(/\D/g, '').slice(0, 6);
                    if (/^\d{6}$/.test(regPin)) {
                        try {
                            const regRes = await axios.post(
                                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}/register`,
                                { messaging_product: 'whatsapp', pin: regPin },
                                {
                                    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
                                    timeout: 12000,
                                    validateStatus: () => true,
                                }
                            );
                            phoneRegistered = Boolean(regRes.status >= 200 && regRes.status < 300 && regRes.data?.success !== false);
                            phoneRegisterMessage = phoneRegistered
                                ? 'Línea registrada en Cloud API.'
                                : (regRes.data?.error?.message || `HTTP ${regRes.status}`);
                        } catch (regErr) {
                            phoneRegisterMessage = regErr.message;
                        }
                    }
                }

                let displayPhone = '';
                let verifiedName = '';
                let qualityRating = '';
                try {
                    const phoneRes = await axios.get(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}`, {
                        params: { fields: 'display_phone_number,verified_name,quality_rating' },
                        headers: { Authorization: `Bearer ${accessToken}` },
                        timeout: 10000,
                        validateStatus: () => true,
                    });
                    if (phoneRes.status >= 200 && phoneRes.status < 300 && phoneRes.data) {
                        displayPhone = String(phoneRes.data.display_phone_number || '');
                        verifiedName = String(phoneRes.data.verified_name || '');
                        qualityRating = String(phoneRes.data.quality_rating || '');
                    }
                } catch (_) {}

                result = { accessToken, wabaId, phoneNumberId, displayPhone, verifiedName, qualityRating, wabaSubscribed, phoneRegistered, phoneRegisterMessage };
            }

            if (!result?.accessToken || !result?.phoneNumberId || !result?.wabaId) {
                return res.status(400).json({ error: 'La respuesta de Meta no incluyó token y número válidos.' });
            }

            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    provider_mode = 'tech_provider',
                    phone_number_id = ?,
                    waba_id = ?,
                    display_phone = ?,
                    verified_name = ?,
                    quality_rating = ?,
                    access_token_enc = ?,
                    connection_status = 'connected',
                    last_verified_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`,
                [
                    String(result.phoneNumberId).trim(),
                    String(result.wabaId).trim(),
                    result.displayPhone || null,
                    result.verifiedName || null,
                    result.qualityRating || null,
                    encryptSecret(result.accessToken),
                ]
            );

            logAudit('CRM_EMBEDDED_SIGNUP_CONNECTED', req.user?.id || 'admin', req.ip, {
                phoneNumberId: result.phoneNumberId,
                wabaId: result.wabaId,
                viaSaasHub: Boolean(saasCfg.url && saasCfg.key),
            });

            const isMaster = isSupportMasterUser(req.user);
            const [updated, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            return res.json({
                success: true,
                message: isMaster
                    ? 'WhatsApp conectado en 1 clic mediante Embedded Signup.'
                    : 'Línea de WhatsApp conectada correctamente.',
                data: sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
                binding: isMaster
                    ? {
                        phoneNumberId: result.phoneNumberId,
                        wabaId: result.wabaId,
                        displayPhone: result.displayPhone || '',
                        verifiedName: result.verifiedName || '',
                        qualityRating: result.qualityRating || '',
                        wabaSubscribed: Boolean(result.wabaSubscribed),
                        centralWebhookUrl: result.centralWebhookUrl || null,
                    }
                    : {
                        displayPhone: result.displayPhone || '',
                        verifiedName: result.verifiedName || '',
                        qualityRating: result.qualityRating || '',
                    },
            });
        } catch (err) {
            const isMaster = isSupportMasterUser(req.user);
            return res.status(400).json({
                error: isMaster
                    ? (err.message || 'No se pudo completar el enlace con Meta Embedded Signup')
                    : 'No se pudo completar la vinculación con WhatsApp. Intenta de nuevo.'
            });
        }
    });

    router.post('/register-phone', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            const current = await ensureConfigRow();
            const phoneNumberId = String(current.phone_number_id || '').trim();
            const rawToken = decryptSecret(current.access_token_enc);
            const pin = String(req.body?.pin || process.env.META_WA_REGISTER_PIN || '202601').replace(/\D/g, '').slice(0, 6);

            if (!phoneNumberId || !rawToken) {
                return res.status(400).json({ error: 'Primero vincula una línea de WhatsApp antes de activarla.' });
            }
            if (!/^\d{6}$/.test(pin)) {
                return res.status(400).json({ error: 'Ingresa un PIN de 6 dígitos para registrar la línea en Cloud API.' });
            }

            const regRes = await axios.post(
                `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}/register`,
                { messaging_product: 'whatsapp', pin },
                {
                    headers: { Authorization: `Bearer ${rawToken}`, 'Content-Type': 'application/json' },
                    timeout: 12000,
                    maxRedirects: 0,
                    validateStatus: () => true,
                }
            );

            if (regRes.status < 200 || regRes.status >= 300 || regRes.data?.success === false) {
                const metaErr = regRes.data?.error?.message || `Meta respondió HTTP ${regRes.status}`;
                return res.status(400).json({ error: `No se pudo activar la línea: ${metaErr}` });
            }

            let displayPhone = current.display_phone || '';
            let verifiedName = current.verified_name || '';
            let qualityRating = 'CONNECTED';
            try {
                const phoneRes = await axios.get(
                    `https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}`,
                    {
                        params: { fields: 'display_phone_number,verified_name,quality_rating,status' },
                        headers: { Authorization: `Bearer ${rawToken}` },
                        timeout: 10000,
                        validateStatus: () => true,
                    }
                );
                if (phoneRes.status >= 200 && phoneRes.status < 300 && phoneRes.data) {
                    displayPhone = String(phoneRes.data.display_phone_number || displayPhone);
                    verifiedName = String(phoneRes.data.verified_name || verifiedName);
                    const q = phoneRes.data.quality_rating;
                    const st = phoneRes.data.status;
                    qualityRating = (q && String(q).toUpperCase() !== 'UNKNOWN')
                        ? String(q)
                        : (st && String(st).toUpperCase() !== 'UNKNOWN' ? String(st) : 'CONNECTED');
                }
            } catch (_) {}

            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    display_phone = COALESCE(NULLIF(?, ''), display_phone),
                    verified_name = COALESCE(NULLIF(?, ''), verified_name),
                    quality_rating = COALESCE(NULLIF(?, ''), quality_rating),
                    connection_status = 'connected',
                    last_verified_at = CURRENT_TIMESTAMP,
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`,
                [displayPhone, verifiedName, qualityRating]
            );

            logAudit('CRM_PHONE_REGISTERED', req.user?.id || 'admin', req.ip, { phoneNumberId });
            const [updated, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);

            return res.json({
                success: true,
                message: 'Línea registrada y activada en Meta Cloud API. Ya puedes enviar mensajes.',
                data: sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
            });
        } catch (err) {
            return res.status(500).json({ error: err.message || 'Error activando la línea en Meta Cloud API' });
        }
    });

    router.post('/embedded-signup/disconnect', verifyToken, requireRole(['admin']), checkFeature('aiCrmEmbeddedSignup'), async (req, res) => {
        try {
            const isMaster = isSupportMasterUser(req.user);
            await disconnectWhatsAppEmbeddedViaSaas();
            await runAsync(
                `UPDATE crm_whatsapp_config SET
                    access_token_enc = NULL,
                    waba_id = NULL,
                    phone_number_id = NULL,
                    display_phone = NULL,
                    verified_name = NULL,
                    quality_rating = NULL,
                    connection_status = 'disconnected',
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = 'default'`
            );
            logAudit('CRM_EMBEDDED_SIGNUP_DISCONNECTED', req.user?.id || 'admin', req.ip, {});
            const [updated, saasAiPolicy] = await Promise.all([
                ensureConfigRow(),
                getAiPolicy().catch(() => ({ managed: false })),
            ]);
            return res.json({
                success: true,
                message: isMaster ? 'WhatsApp desvinculado de Embedded Signup.' : 'Línea de WhatsApp desvinculada.',
                data: sanitizeConfigForClient(updated, req, saasAiPolicy, isMaster),
            });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo desvincular WhatsApp' });
        }
    });

    return router;
};
