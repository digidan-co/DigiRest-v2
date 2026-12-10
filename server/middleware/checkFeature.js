const { getFeatures } = require('../config/features');

/**
 * Middleware para bloquear rutas cuyo feature flag esté desactivado en Dokploy.
 * Mantiene el módulo invisible/inaccesible en instancias de clientes mientras se desarrolla.
 */
function checkFeature(featureName) {
    return (req, res, next) => {
        const features = getFeatures();
        if (!features[featureName]) {
            return res.status(403).json({
                error: 'Módulo no habilitado para esta instancia.',
                code: 'FEATURE_DISABLED',
                feature: featureName,
            });
        }
        return next();
    };
}

module.exports = checkFeature;
