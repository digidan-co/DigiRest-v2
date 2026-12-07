/**
 * Utility: date-helper.js
 * DigiRest v2 - Control Horario de Jornadas y Anulaciones
 * 
 * Determina el corte de jornada a las 11:59:59 p. m. en la zona horaria del restaurante (America/Bogota).
 */

const TIMEZONE = 'America/Bogota';

/**
 * Normaliza un timestamp de SQLite (YYYY-MM-DD HH:MM:SS sin zona horaria, en UTC) o ISO a Date UTC.
 * @param {string|number|Date} timestamp
 * @returns {Date|null}
 */
function parseOrderTimestamp(timestamp) {
    if (!timestamp) return null;
    if (timestamp instanceof Date) return isNaN(timestamp.getTime()) ? null : timestamp;
    if (typeof timestamp === 'number') {
        const d = new Date(timestamp);
        return isNaN(d.getTime()) ? null : d;
    }
    if (typeof timestamp === 'string') {
        let normalized = timestamp.trim();
        if (!normalized) return null;
        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(normalized)) {
            normalized = normalized.replace(' ', 'T');
        }
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(normalized)) {
            normalized += 'Z';
        }
        const d = new Date(normalized);
        return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(timestamp);
    return isNaN(d.getTime()) ? null : d;
}

/**
 * Retorna la fecha YYYY-MM-DD en la zona horaria de Colombia para una fecha/timestamp dada.
 * @param {string|number|Date} timestamp 
 * @returns {string} Fecha en formato YYYY-MM-DD
 */
function getColombiaDateString(timestamp = new Date()) {
    try {
        const d = timestamp ? parseOrderTimestamp(timestamp) : new Date();
        if (!d || isNaN(d.getTime())) return new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
        return d.toLocaleDateString('en-CA', { timeZone: TIMEZONE });
    } catch (e) {
        return new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
    }
}

/**
 * Retorna el rango UTC [00:00:00.000, 23:59:59.999] correspondiente a la jornada actual en America/Bogota.
 * @param {Date} [referenceDate]
 * @returns {{ dateStr: string, startIso: string, endIso: string }}
 */
function getColombiaDayRangeUTC(referenceDate = new Date()) {
    const dateStr = getColombiaDateString(referenceDate);
    const startUtc = new Date(`${dateStr}T00:00:00.000-05:00`);
    const endUtc = new Date(`${dateStr}T23:59:59.999-05:00`);
    return {
        dateStr,
        startIso: startUtc.toISOString(),
        endIso: endUtc.toISOString()
    };
}

/**
 * Valida si un pedido fue creado en la misma jornada del día actual (hasta las 11:59:59 p. m.)
 * @param {string|number|Date} orderTimestamp - Fecha/hora de creación del pedido
 * @returns {boolean} true si el pedido fue registrado hoy; false si pertenece a un día anterior
 */
function isSameDayOrder(orderTimestamp) {
    if (!orderTimestamp) return false;
    const parsed = parseOrderTimestamp(orderTimestamp);
    if (!parsed) return false;
    const orderDate = getColombiaDateString(parsed);
    const todayDate = getColombiaDateString(new Date());
    return orderDate === todayDate;
}

module.exports = {
    TIMEZONE,
    parseOrderTimestamp,
    getColombiaDateString,
    getColombiaDayRangeUTC,
    isSameDayOrder
};
