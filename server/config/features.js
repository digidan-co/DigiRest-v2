// ============================================================
// DigiRest v2 - Feature Flags (Opt-In por Variables de Entorno)
// Por defecto TODO módulo nuevo en desarrollo permanece OCULTO (false)
// hasta activarlo explícitamente en Dokploy (ENABLE_AI_CRM_MODULE=true).
// ============================================================

function getFeatures() {
    const aiCrmBase = process.env.ENABLE_AI_CRM_MODULE === 'true';

    return {
        aiCrm: aiCrmBase,
        aiCrmInbox: aiCrmBase && process.env.ENABLE_AI_CRM_INBOX !== 'false',
        aiCrmBot: aiCrmBase && process.env.ENABLE_AI_CRM_BOT !== 'false',
        aiCrmTemplates: aiCrmBase && process.env.ENABLE_AI_CRM_TEMPLATES !== 'false',
        aiCrmEmbeddedSignup: aiCrmBase && process.env.ENABLE_AI_CRM_EMBEDDED_SIGNUP === 'true',
    };
}

module.exports = { getFeatures };
