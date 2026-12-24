const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../db');
const { verifyToken, requireRole } = require('./auth');
const { logAudit } = require('../utils/auditLogger');

const PLACEHOLDER_PHONES = new Set(['3000000000', '573000000000', '0000000000']);

function normalizeDigits(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    if (digits.startsWith('57') && digits.length === 12) {
        digits = digits.slice(2);
    }
    return digits;
}

function buildPhoneMatchVariants(rawPhone) {
    const cleanRaw = String(rawPhone || '').trim();
    const digitsOnly = cleanRaw.replace(/\D/g, '');
    const normalized = normalizeDigits(cleanRaw);
    const set = new Set();
    if (normalized) {
        set.add(normalized);
        if (normalized.length === 10) {
            set.add(`57${normalized}`);
            set.add(`+57${normalized}`);
        }
    }
    if (digitsOnly) {
        set.add(digitsOnly);
        set.add(`+${digitsOnly}`);
    }
    if (cleanRaw) set.add(cleanRaw);
    return Array.from(set);
}

function hashSuppressedPhone(normalizedPhone) {
    const salt = process.env.SUPPRESSION_HASH_SALT || process.env.JWT_SECRET || 'digirest-ley1581-salt';
    return crypto.createHash('sha256').update(`${salt}:${normalizedPhone}`).digest('hex');
}

function generateRadicado() {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    const d = String(now.getUTCDate()).padStart(2, '0');
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `SUP-${y}${m}${d}-${suffix}`;
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

module.exports = (io) => {

    // --- GET CRM CUSTOMERS STATS / KPIS ---
    router.get('/customers/stats', verifyToken, requireRole(['admin', 'cajero']), (req, res) => {
        const statsSql = `
            SELECT 
                COUNT(*) as total_customers,
                SUM(CASE WHEN total_orders >= 3 THEN 1 ELSE 0 END) as frequent_customers,
                SUM(CASE WHEN last_order_at IS NOT NULL AND (julianday('now', '-5 hours') - julianday(last_order_at)) >= 15 THEN 1 ELSE 0 END) as inactive_customers,
                COALESCE(AVG(total_spent), 0) as avg_spent,
                COALESCE(SUM(total_spent), 0) as total_revenue
            FROM customers
            WHERE phone NOT IN ('3000000000', '573000000000', '0000000000', 'SUPRIMIDO')
        `;

        const localSql = `
            SELECT 
                COUNT(*) as local_orders_count,
                COALESCE(SUM(total), 0) as local_revenue
            FROM orders
            WHERE COALESCE(status, '') NOT IN ('Anulado', 'Cancelado')
              AND UPPER(TRIM(COALESCE(phone, ''))) != 'SUPRIMIDO'
              AND LOWER(TRIM(COALESCE(client, ''))) != 'cliente eliminado'
              AND (
                  TRIM(COALESCE(phone, '')) = ''
                  OR phone IN ('3000000000', '573000000000', '0000000000')
                  OR LOWER(TRIM(COALESCE(client, ''))) IN ('cliente final', 'consumidor final')
              )
        `;

        db.get(statsSql, [], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            db.get(localSql, [], (localErr, localRow) => {
                if (localErr) return res.status(500).json({ error: localErr.message });
                res.json({
                    totalCustomers: row?.total_customers || 0,
                    frequentCustomers: row?.frequent_customers || 0,
                    inactiveCustomers: row?.inactive_customers || 0,
                    avgSpent: Math.round(row?.avg_spent || 0),
                    totalRevenue: row?.total_revenue || 0,
                    localCustomersCount: localRow?.local_orders_count || 0,
                    localRevenue: localRow?.local_revenue || 0
                });
            });
        });
    });

    // --- GET ALL CUSTOMERS WITH SEARCH & FILTER ---
    router.get('/customers', verifyToken, requireRole(['admin', 'cajero']), (req, res) => {
        const { search = '', filter = 'all', sort = 'last_order' } = req.query;

        let sql = `
            SELECT 
                c.*,
                ROUND(julianday('now', '-5 hours') - julianday(c.last_order_at)) as days_since_last_order,
                CASE 
                    WHEN c.total_orders >= 3 THEN 'frequent'
                    WHEN c.last_order_at IS NOT NULL AND (julianday('now', '-5 hours') - julianday(c.last_order_at)) >= 15 THEN 'inactive'
                    WHEN c.total_orders = 1 THEN 'new'
                    ELSE 'regular'
                END as customer_segment
            FROM customers c
            WHERE c.phone NOT IN ('3000000000', '573000000000', '0000000000', 'SUPRIMIDO')
        `;
        const params = [];

        if (search && search.trim().length > 0) {
            const cleanSearch = `%${search.trim().toLowerCase()}%`;
            sql += ` AND (LOWER(c.name) LIKE ? OR c.phone LIKE ? OR LOWER(COALESCE(c.address, '')) LIKE ? OR LOWER(COALESCE(c.delivery_zone, '')) LIKE ?)`;
            params.push(cleanSearch, cleanSearch, cleanSearch, cleanSearch);
        }

        if (filter === 'frequent') {
            sql += ` AND c.total_orders >= 3`;
        } else if (filter === 'inactive') {
            sql += ` AND c.last_order_at IS NOT NULL AND (julianday('now', '-5 hours') - julianday(c.last_order_at)) >= 15`;
        } else if (filter === 'new') {
            sql += ` AND c.total_orders = 1`;
        }

        if (sort === 'orders') {
            sql += ` ORDER BY c.total_orders DESC, c.total_spent DESC`;
        } else if (sort === 'spent') {
            sql += ` ORDER BY c.total_spent DESC, c.total_orders DESC`;
        } else if (sort === 'name') {
            sql += ` ORDER BY c.name ASC`;
        } else {
            sql += ` ORDER BY c.last_order_at DESC, c.total_spent DESC`;
        }

        sql += ` LIMIT 150`;

        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows || []);
        });
    });

    // --- GET LEY 1581 SUPPRESSION LOG (RADICADOS, NO PII) ---
    router.get('/customers/suppressions', verifyToken, requireRole(['admin']), async (_req, res) => {
        try {
            const rows = await dbAll(
                `SELECT id, radicado, mode, reason, executed_by, stats_json, created_at
                 FROM privacy_suppressions
                 ORDER BY created_at DESC
                 LIMIT 100`
            );
            res.json(rows.map(r => {
                let stats = {};
                try { stats = JSON.parse(r.stats_json || '{}'); } catch (_) { }
                return {
                    id: r.id,
                    radicado: r.radicado,
                    mode: r.mode,
                    reason: r.reason || '',
                    executed_by: r.executed_by || 'admin',
                    stats,
                    created_at: r.created_at,
                };
            }));
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // --- SUPPRESS / ANONYMIZE CUSTOMER DATA (LEY 1581 DE 2012) ---
    router.post('/customers/suppress', verifyToken, requireRole(['admin']), async (req, res) => {
        const rawPhone = String(req.body?.phone || '').trim();
        const mode = String(req.body?.mode || 'anonymize').trim() === 'legal_hold' ? 'legal_hold' : 'anonymize';
        const reason = String(req.body?.reason || 'Solicitud de supresión Ley 1581').trim().slice(0, 220);

        const normalized = normalizeDigits(rawPhone);
        if (!normalized || normalized.length < 7 || PLACEHOLDER_PHONES.has(normalized) || /^0+$/.test(normalized)) {
            return res.status(400).json({ error: 'Ingresa un número de teléfono válido (no genérico ni de local).' });
        }

        const variants = buildPhoneMatchVariants(rawPhone);
        const normDigitsSet = Array.from(new Set(variants.map(v => v.replace(/\D/g, '')).filter(Boolean)));
        const inPlaceholders = normDigitsSet.map(() => '?').join(',');
        const exactPlaceholders = variants.map(() => '?').join(',');
        const phoneExpr = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${col}, ''), ' ', ''), '-', ''), '+', ''), '(', '')`;
        const phoneExprClose = (col) => `REPLACE(${phoneExpr(col)}, ')', '')`;

        const radicado = generateRadicado();
        const phoneHash = hashSuppressedPhone(normalized);
        const executedBy = req.user?.name || req.user?.username || req.user?.id || 'admin';

        const stats = {
            customersDeleted: 0,
            ordersAnonymized: 0,
            ordersLegalHold: 0,
            conversationsDeleted: 0,
            messagesDeleted: 0,
            reviewsDeleted: 0,
            reservationsAnonymized: 0,
        };

        try {
            await dbRun('BEGIN TRANSACTION');

            // 1. WhatsApp CRM conversations & messages (delete permanently)
            const convRows = await dbAll(
                `SELECT id FROM crm_conversations
                 WHERE wa_phone IN (${exactPlaceholders})
                    OR ${phoneExprClose('wa_phone')} IN (${inPlaceholders})`,
                [...variants, ...normDigitsSet]
            );
            if (convRows.length > 0) {
                const convIds = convRows.map(c => c.id);
                const convPh = convIds.map(() => '?').join(',');
                const msgDel = await dbRun(`DELETE FROM crm_messages WHERE conversation_id IN (${convPh})`, convIds);
                stats.messagesDeleted = msgDel.changes || 0;
                const convDel = await dbRun(`DELETE FROM crm_conversations WHERE id IN (${convPh})`, convIds);
                stats.conversationsDeleted = convDel.changes || 0;
            }

            // 2. Reviews (delete permanently)
            const revDel = await dbRun(
                `DELETE FROM reviews
                 WHERE phone IN (${exactPlaceholders})
                    OR ${phoneExprClose('phone')} IN (${inPlaceholders})`,
                [...variants, ...normDigitsSet]
            );
            stats.reviewsDeleted = revDel.changes || 0;

            // 3. Reservations (anonymize personal fields, keep table/pax/date stats)
            const resUpd = await dbRun(
                `UPDATE reservations
                 SET client_name = 'Cliente Eliminado', phone = '', observation = ''
                 WHERE phone IN (${exactPlaceholders})
                    OR ${phoneExprClose('phone')} IN (${inPlaceholders})`,
                [...variants, ...normDigitsSet]
            );
            stats.reservationsAnonymized = resUpd.changes || 0;

            // 4. Orders (NEVER delete — preserve 100% accounting integrity)
            if (mode === 'anonymize') {
                const ordUpd = await dbRun(
                    `UPDATE orders
                     SET client = 'Cliente Eliminado',
                         phone = 'SUPRIMIDO',
                         address = '',
                         delivery_zone = '',
                         notes = '',
                         legal_hold = 0
                     WHERE phone IN (${exactPlaceholders})
                        OR ${phoneExprClose('phone')} IN (${inPlaceholders})`,
                    [...variants, ...normDigitsSet]
                );
                stats.ordersAnonymized = ordUpd.changes || 0;
            } else {
                const ordHold = await dbRun(
                    `UPDATE orders
                     SET legal_hold = 1
                     WHERE phone IN (${exactPlaceholders})
                        OR ${phoneExprClose('phone')} IN (${inPlaceholders})`,
                    [...variants, ...normDigitsSet]
                );
                stats.ordersLegalHold = ordHold.changes || 0;
            }

            // 5. CRM Customers directory (delete permanently)
            const custDel = await dbRun(
                `DELETE FROM customers
                 WHERE phone IN (${exactPlaceholders})
                    OR ${phoneExprClose('phone')} IN (${inPlaceholders})`,
                [...variants, ...normDigitsSet]
            );
            stats.customersDeleted = custDel.changes || 0;

            // 6. Store non-PII suppression ledger record (irreversible SHA-256 hash)
            await dbRun(
                `INSERT INTO privacy_suppressions (radicado, phone_hash, mode, reason, executed_by, stats_json)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [radicado, phoneHash, mode, reason, executedBy, JSON.stringify(stats)]
            );

            await dbRun('COMMIT');

            // 7. Audit log (NO raw phone or customer name stored!)
            logAudit('CUSTOMER_DATA_SUPPRESSED', req.user?.id || 'admin', req.ip, {
                radicado,
                mode,
                reason,
                executedBy,
                ...stats,
            });

            if (io) {
                io.emit('customers_updated');
            }

            res.json({
                success: true,
                radicado,
                mode,
                reason,
                executedAt: new Date().toISOString(),
                stats,
            });
        } catch (err) {
            try { await dbRun('ROLLBACK'); } catch (_) { }
            console.error('❌ Error en supresión de datos Ley 1581:', err.message);
            res.status(500).json({ error: 'No se pudo completar la supresión de datos: ' + err.message });
        }
    });

    // --- GET SINGLE CUSTOMER PROFILE + ORDER HISTORY ---
    router.get('/customers/:phone', verifyToken, requireRole(['admin', 'cajero']), (req, res) => {
        const { phone } = req.params;

        db.get(`
            SELECT 
                c.*,
                ROUND(julianday('now', '-5 hours') - julianday(c.last_order_at)) as days_since_last_order
            FROM customers c WHERE c.phone = ?
        `, [phone], (err, customer) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!customer) return res.status(404).json({ error: 'Cliente no encontrado' });

            // Fetch order history for this phone
            const ordersSql = `
                SELECT id, total, type, payment, status, items, timestamp, delivery_zone, delivery_fee, notes
                FROM orders 
                WHERE phone = ? 
                ORDER BY timestamp DESC 
                LIMIT 25
            `;
            db.all(ordersSql, [phone], (ordersErr, orders) => {
                if (ordersErr) return res.status(500).json({ error: ordersErr.message });

                const parsedOrders = (orders || []).map(o => {
                    let items = [];
                    try { items = typeof o.items === 'string' ? JSON.parse(o.items) : o.items; } catch (e) { }
                    return { ...o, items };
                });

                res.json({
                    customer,
                    orders: parsedOrders
                });
            });
        });
    });

    // --- UPDATE CUSTOMER PROFILE & NOTES ---
    router.put('/customers/:phone', verifyToken, requireRole(['admin', 'cajero']), (req, res) => {
        const { phone } = req.params;
        const { name, address, delivery_zone, notes } = req.body;

        const cleanName = name ? name.trim().slice(0, 100) : null;
        const cleanAddr = address !== undefined ? (address ? address.trim().slice(0, 150) : '') : null;
        const cleanZone = delivery_zone !== undefined ? (delivery_zone ? delivery_zone.trim().slice(0, 80) : '') : null;
        const cleanNotes = notes !== undefined ? (notes ? notes.trim().slice(0, 500) : '') : null;

        const updateFields = [];
        const params = [];

        if (cleanName !== null) { updateFields.push('name = ?'); params.push(cleanName); }
        if (cleanAddr !== null) { updateFields.push('address = ?'); params.push(cleanAddr); }
        if (cleanZone !== null) { updateFields.push('delivery_zone = ?'); params.push(cleanZone); }
        if (cleanNotes !== null) { updateFields.push('notes = ?'); params.push(cleanNotes); }

        updateFields.push('updated_at = CURRENT_TIMESTAMP');
        params.push(phone);

        const sql = `UPDATE customers SET ${updateFields.join(', ')} WHERE phone = ?`;
        db.run(sql, params, function (err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: 'Cliente no encontrado' });

            io.emit('customers_updated');
            res.json({ message: 'Cliente actualizado correctamente', phone });
        });
    });

    // --- SYNC / BACKFILL CUSTOMERS FROM ORDERS ---
    router.post('/customers/sync', verifyToken, requireRole(['admin']), (req, res) => {
        if (db.syncCustomersFromOrders) {
            db.syncCustomersFromOrders((err) => {
                if (err) return res.status(500).json({ error: err.message });
                io.emit('customers_updated');
                res.json({ message: 'Sincronización de clientes completada con éxito' });
            });
        } else {
            res.status(500).json({ error: 'Método de sincronización no disponible' });
        }
    });

    return router;
};
