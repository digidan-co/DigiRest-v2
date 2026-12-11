const express = require('express');
const router = express.Router();
const { verifyToken, requireRole } = require('./auth');
const {
    getBotRemindersConfig,
    saveBotRemindersConfig,
    emitReminderToRooms,
    evaluateBotReminders,
} = require('../services/digirestBotService');

module.exports = (io) => {
    // Obtener configuración de DigiRest Bot (para cualquier staff autenticado)
    router.get('/config', verifyToken, async (_req, res) => {
        try {
            const config = await getBotRemindersConfig();
            return res.json({ success: true, data: config });
        } catch (err) {
            return res.status(500).json({ error: 'Error cargando configuración de DigiRest Bot' });
        }
    });

    // Actualizar configuración de recordatorios (solo admin)
    router.put('/config', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const saved = await saveBotRemindersConfig(req.body || {});
            if (io) {
                io.emit('bot_reminders_config_updated', saved);
            }
            // Evaluar inmediatamente por si bajó el umbral y ya aplica un aviso
            setImmediate(() => {
                evaluateBotReminders({ io }).catch(() => {});
            });
            return res.json({ success: true, message: 'Configuración de DigiRest Bot guardada', data: saved });
        } catch (err) {
            return res.status(500).json({ error: 'Error guardando configuración de DigiRest Bot' });
        }
    });

    // Disparar un globo de prueba en vivo hacia los roles configurados (solo admin)
    router.post('/test', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const cfg = await getBotRemindersConfig();
            const sampleKind = req.body?.kind === 'reservation' ? 'reservation' : 'stalled_order';
            const nowIso = new Date().toISOString();

            const payload = sampleKind === 'reservation'
                ? {
                    id: `test:res:${Date.now()}`,
                    kind: 'reservation',
                    isTest: true,
                    title: 'Recordatorio de Reserva (Prueba)',
                    message: 'Carlos Mendoza · 4 pers. · Mesa 5 (En 55 min)',
                    badge: 'En 55 min',
                    durationSeconds: cfg.bubbleDurationSeconds,
                    soundEnabled: cfg.soundEnabled,
                    createdAt: nowIso,
                    details: {
                        reservationId: 'DEMO-1',
                        clientName: 'Carlos Mendoza',
                        phone: '3001234567',
                        tableNum: '5',
                        pax: 4,
                        observation: 'Celebración de cumpleaños cerca a ventana',
                        status: 'confirmada',
                        reservationDateFormatted: 'Hoy · 7:30 p. m.',
                        minutesRemaining: 55,
                    },
                }
                : {
                    id: `test:order:${Date.now()}`,
                    kind: 'stalled_order',
                    isTest: true,
                    title: 'Pedido #PG99 sin movimiento (Prueba)',
                    message: `Lleva ${cfg.stalledOrderMinutes} min en "En Preparación" · Laura Gómez`,
                    badge: `${cfg.stalledOrderMinutes} min`,
                    durationSeconds: cfg.bubbleDurationSeconds,
                    soundEnabled: cfg.soundEnabled,
                    createdAt: nowIso,
                    details: {
                        orderId: 'PG99',
                        clientName: 'Laura Gómez',
                        phone: '3109876543',
                        type: 'Domicilio',
                        status: 'En Preparación',
                        tableNum: '',
                        address: 'Calle 12 # 8-45',
                        deliveryZone: 'Centro',
                        total: 54000,
                        notes: 'Sin cebolla en la hamburguesa',
                        elapsedMinutes: cfg.stalledOrderMinutes,
                        statusUpdatedAtFormatted: 'Hace un momento',
                        items: [
                            { name: 'Hamburguesa Especial', qty: 2, price: 22000, variantName: 'Doble carne' },
                            { name: 'Limonada Natural', qty: 2, price: 5000, variantName: '' },
                        ],
                    },
                };

            emitReminderToRooms(io, [...new Set([...cfg.targetRoles, 'admin'])], payload);
            return res.json({ success: true, payload });
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo enviar la prueba de DigiRest Bot' });
        }
    });

    return router;
};
