const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { verifyToken, requireRole } = require('./auth');
const { parseOrderTimestamp } = require('../utils/date-helper');

module.exports = (io) => {

    // ========================
    // TASKS
    // ========================
    router.get('/tasks', verifyToken, (req, res) => {
        db.all("SELECT * FROM tasks ORDER BY status DESC, due_date ASC", [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/tasks', verifyToken, (req, res) => {
        const { description, due_date } = req.body;
        if (!description) return res.status(400).json({ error: "Description required" });

        db.run("INSERT INTO tasks (description, due_date) VALUES (?, ?)", [description, due_date], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ id: this.lastID, description, due_date, status: 'pending' });
        });
    });

    router.put('/tasks/:id', verifyToken, (req, res) => {
        const { id } = req.params;
        const { status } = req.body;
        db.run("UPDATE tasks SET status = ? WHERE id = ?", [status, id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // PATCH /tasks/:id — used by frontend toggleTask (sends {completed: bool})
    router.patch('/tasks/:id', verifyToken, (req, res) => {
        const { id } = req.params;
        const { completed } = req.body;
        const status = completed ? 'done' : 'pending';
        db.run("UPDATE tasks SET status = ? WHERE id = ?", [status, id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    router.delete('/tasks/:id', verifyToken, (req, res) => {
        const { id } = req.params;
        db.run("DELETE FROM tasks WHERE id = ?", [id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // ========================
    // RESERVATIONS
    // ========================
    router.get('/reservations', verifyToken, (req, res) => {
        // Only return upcoming reservations (from start of today onwards, Colombia timezone UTC-5)
        // We compute Colombia's midnight: today in Bogotá = UTC - 5 hours
        const nowUTC = new Date();
        // Colombia offset is UTC-5, i.e. subtract 5 hours from UTC to get COT
        const colombiaMidnightUTC = new Date(nowUTC);
        colombiaMidnightUTC.setUTCHours(colombiaMidnightUTC.getUTCHours() - 5); // shift to COT
        colombiaMidnightUTC.setUTCHours(0, 0, 0, 0); // midnight in COT = midnight UTC after shift
        colombiaMidnightUTC.setUTCHours(colombiaMidnightUTC.getUTCHours() + 5); // shift back to UTC
        const todayISO = colombiaMidnightUTC.toISOString();

        db.all(
            "SELECT * FROM reservations WHERE reservation_date >= ? ORDER BY reservation_date ASC",
            [todayISO],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows);
            }
        );
    });

    router.post('/reservations', verifyToken, (req, res) => {
        const { client_name, phone, table_num, pax, observation, reservation_date } = req.body;

        if (!client_name || !reservation_date) {
            return res.status(400).json({ error: "Name and Date required" });
        }

        const sql = `INSERT INTO reservations (client_name, phone, table_num, pax, observation, reservation_date) 
                     VALUES (?, ?, ?, ?, ?, ?)`;

        db.run(sql, [client_name, phone, table_num, pax, observation, reservation_date], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ id: this.lastID, msg: "Reserva creada" });
        });
    });

    router.put('/reservations/:id', verifyToken, (req, res) => {
        const { id } = req.params;
        const { client_name, phone, table_num, pax, observation, reservation_date } = req.body;

        if (!client_name || !reservation_date) {
            return res.status(400).json({ error: "Name and Date required" });
        }

        const sql = `UPDATE reservations 
                     SET client_name = ?, phone = ?, table_num = ?, pax = ?, observation = ?, reservation_date = ?
                     WHERE id = ?`;

        db.run(sql, [client_name, phone, table_num, pax, observation, reservation_date, id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: "Reserva no encontrada" });
            res.json({ success: true });
        });
    });

    router.delete('/reservations/:id', verifyToken, (req, res) => {
        const { id } = req.params;
        db.run("DELETE FROM reservations WHERE id = ?", [id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });

    // ========================
    // NOTES LOG (HISTORY)
    // ========================
    // We need to populate this log when notes are created too.
    // For now, let's expose the read endpoint.
    // The population should happen in `routes/notes.js` -> I need to update that too.
    router.get('/notes-history', verifyToken, (req, res) => {
        db.all("SELECT * FROM notes_log ORDER BY created_at DESC LIMIT 200", [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.delete('/notes-history/:id', verifyToken, requireRole(['admin']), (req, res) => {
        const { id } = req.params;
        db.run("DELETE FROM notes_log WHERE id = ?", [id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });
    // ========================
    // OPTIMIZE IMAGES TOOL
    // ========================
    router.get('/optimize-images', verifyToken, requireRole(['admin']), async (req, res) => {
        const fs = require('fs');
        const path = require('path');
        const uploadsDir = path.join(__dirname, '..', 'uploads');
        
        if (!fs.existsSync(uploadsDir)) {
            fs.mkdirSync(uploadsDir, { recursive: true });
        }

        try {
            const sharp = require('sharp');
            const rows = await new Promise((resolve, reject) => {
                db.all("SELECT id, name, img FROM products WHERE img IS NOT NULL", [], (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows);
                });
            });

            let processed = 0;
            let errors = 0;

            for (const row of rows) {
                try {
                    // 1. Check if it's Base64
                    if (row.img.startsWith('data:image/')) {
                        const matches = row.img.match(/^data:image\/([A-Za-z-+\/]+);base64,(.+)$/);
                        if (matches && matches.length === 3) {
                            const buffer = Buffer.from(matches[2], 'base64');
                            const filename = `optimized_prod_${row.id}_${Date.now()}.webp`;
                            const filepath = path.join(uploadsDir, filename);
                            
                            await sharp(buffer).webp({ quality: 80 }).toFile(filepath);
                            
                            const newImgUrl = `/server/uploads/${filename}`;
                            await new Promise((resolve) => {
                                db.run("UPDATE products SET img = ? WHERE id = ?", [newImgUrl, row.id], resolve);
                            });
                            processed++;
                        }
                    } 
                    // 2. Check if it's a local JPG/PNG
                    else if (row.img.startsWith('/server/uploads/') && !row.img.endsWith('.webp')) {
                        const oldFilename = row.img.replace('/server/uploads/', '');
                        const oldFilepath = path.join(uploadsDir, oldFilename);
                        
                        if (fs.existsSync(oldFilepath)) {
                            const newFilename = oldFilename.replace(/\.[^/.]+$/, "") + ".webp";
                            const newFilepath = path.join(uploadsDir, newFilename);
                            
                            await sharp(oldFilepath).webp({ quality: 80 }).toFile(newFilepath);
                            
                            const newImgUrl = `/server/uploads/${newFilename}`;
                            await new Promise((resolve) => {
                                db.run("UPDATE products SET img = ? WHERE id = ?", [newImgUrl, row.id], resolve);
                            });
                            
                            // Delete old file
                            fs.unlinkSync(oldFilepath);
                            processed++;
                        }
                    }
                } catch (e) {
                    console.error("Optimization error for row", row.id, e);
                    errors++;
                }
            }

            res.json({ 
                message: "¡Optimización masiva a WebP completada!",
                totalProcesadas: processed,
                errores: errors,
                nota: "Por favor, recarga tu página (o reinicia el backend) para que la memoria baje."
            });

        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    // ==========================================
    // SYSTEM REAL STATS (SQLite + Storage)
    // ==========================================
    let cachedStats = null;
    let lastStatsFetch = 0;

    function invalidateStatsCache() {
        cachedStats = null;
        lastStatsFetch = 0;
    }
    router.invalidateStatsCache = invalidateStatsCache;

    router.get('/system/stats', verifyToken, requireRole(['admin', 'cajero']), async (req, res) => {
        const now = Date.now();
        // 15 seconds TTL cache to prevent disk/db thrashing on fast reloads (bypass si se pide _t o force)
        if (!req.query._t && !req.query.force && cachedStats && (now - lastStatsFetch) < 15000) {
            return res.json(cachedStats);
        }

        try {
            const queryCount = (sql) => new Promise((resolve) => {
                db.get(sql, [], (err, row) => {
                    if (err || !row) resolve(0);
                    else resolve(row.count || 0);
                });
            });

            const [
                ordersCount,
                productsCount,
                categoriesCount,
                usersCount,
                gastosCount,
                cierreCount,
                tasksCount,
                reservationsCount,
                notesCount,
                proofsCount,
                productsWithImgCount
            ] = await Promise.all([
                queryCount("SELECT COUNT(*) as count FROM orders"),
                queryCount("SELECT COUNT(*) as count FROM products"),
                queryCount("SELECT COUNT(*) as count FROM categories"),
                queryCount("SELECT COUNT(*) as count FROM users WHERE id != 'digidan_master_admin'"),
                queryCount("SELECT COUNT(*) as count FROM gastos_dia"),
                queryCount("SELECT COUNT(*) as count FROM cierre_cajas"),
                queryCount("SELECT COUNT(*) as count FROM tasks"),
                queryCount("SELECT COUNT(*) as count FROM reservations"),
                queryCount("SELECT COUNT(*) as count FROM order_notes"),
                queryCount("SELECT COUNT(*) as count FROM orders WHERE proof IS NOT NULL AND proof != '' AND proof != 'null' AND proof != 'undefined'"),
                queryCount("SELECT COUNT(*) as count FROM products WHERE img IS NOT NULL AND img != '' AND img != 'null' AND img NOT LIKE '%noimage%' AND img NOT LIKE '%placeholder%'")
            ]);

            const otherRecords = usersCount + gastosCount + cierreCount + tasksCount + reservationsCount + notesCount;
            const totalRecords = ordersCount + productsCount + categoriesCount + otherRecords;

            // Measure SQLite DB size on disk (pos.sqlite, wal, shm)
            const dataDir = path.resolve(__dirname, '../data');
            let dbSizeBytes = 0;
            const dbFiles = ['pos.sqlite', 'pos.sqlite-wal', 'pos.sqlite-shm'];
            for (const f of dbFiles) {
                const fp = path.join(dataDir, f);
                if (fs.existsSync(fp)) {
                    try {
                        dbSizeBytes += fs.statSync(fp).size;
                    } catch (e) {}
                }
            }

            // Measure files count and total size in uploads directory (images/proofs vs WhatsApp audios)
            const uploadsDir = path.resolve(__dirname, '../uploads');
            const AUDIO_EXT_RE = /\.(ogg|opus|mp3|m4a|aac|wav|webm|amr)$/i;
            let imgCount = 0;
            let imgSizeBytes = 0;
            let audiosCount = 0;
            let audiosSizeBytes = 0;
            let visualCount = 0;
            let visualSizeBytes = 0;
            if (fs.existsSync(uploadsDir)) {
                try {
                    const files = fs.readdirSync(uploadsDir);
                    for (const file of files) {
                        if (file.startsWith('.')) continue;
                        const fp = path.join(uploadsDir, file);
                        const stat = fs.statSync(fp);
                        if (stat.isFile()) {
                            imgCount++;
                            imgSizeBytes += stat.size;
                            if (/^wa_audio_/i.test(file) || AUDIO_EXT_RE.test(file)) {
                                audiosCount++;
                                audiosSizeBytes += stat.size;
                            } else {
                                visualCount++;
                                visualSizeBytes += stat.size;
                            }
                        }
                    }
                } catch (e) {}
            }

            const formatBytes = (bytes) => {
                if (!bytes || bytes === 0) return '0 KB';
                if (bytes < 1024) return `${bytes} B`;
                if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
                return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
            };

            const rawStorageMb = process.env.MAX_IMAGE_STORAGE_MB 
                || process.env.MAX_STORAGE_MB 
                || process.env.STORAGE_LIMIT_MB 
                || process.env.MAX_IMAGE_MB 
                || process.env.MAX_IMAGES_MB 
                || process.env.MAX_STORAGE 
                || process.env.STORAGE_LIMIT 
                || process.env.STORAGE_MB;
            const maxImageStorageMb = rawStorageMb ? (parseInt(String(rawStorageMb).replace(/[^0-9]/g, ''), 10) || 50) : 50;

            const rawRecordsLimit = process.env.MAX_RECORDS_LIMIT 
                || process.env.RECORDS_LIMIT 
                || process.env.MAX_RECORDS;
            const maxRecordsLimit = rawRecordsLimit ? (parseInt(String(rawRecordsLimit).replace(/[^0-9]/g, ''), 10) || 15000) : 15000;

            const maxStorageBytes = maxImageStorageMb * 1024 * 1024;
            const storagePercentUsed = maxStorageBytes > 0 
                ? parseFloat(Math.min(100, (imgSizeBytes / maxStorageBytes) * 100).toFixed(1)) 
                : 0;

            const stats = {
                records: {
                    orders: ordersCount,
                    products: productsCount,
                    categories: categoriesCount,
                    others: otherRecords,
                    total: totalRecords,
                    limit: maxRecordsLimit
                },
                database: {
                    sizeBytes: dbSizeBytes,
                    sizeFormatted: formatBytes(dbSizeBytes)
                },
                images: {
                    count: imgCount,
                    sizeBytes: imgSizeBytes,
                    sizeFormatted: formatBytes(imgSizeBytes),
                    sizeMB: parseFloat((imgSizeBytes / (1024 * 1024)).toFixed(2)),
                    limitMB: maxImageStorageMb,
                    limitBytes: maxStorageBytes,
                    percentUsed: storagePercentUsed,
                    proofsCount: proofsCount,
                    productsCount: productsWithImgCount,
                    visualCount: visualCount,
                    visualSizeBytes: visualSizeBytes,
                    visualSizeFormatted: formatBytes(visualSizeBytes),
                    audiosCount: audiosCount,
                    audiosSizeBytes: audiosSizeBytes,
                    audiosSizeFormatted: formatBytes(audiosSizeBytes)
                },
                health: 'ok',
                timestamp: new Date().toISOString()
            };

            cachedStats = stats;
            lastStatsFetch = now;
            res.json(stats);
        } catch (error) {
            console.error('Error in /system/stats:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // ==========================================
    // PURGE ANCIENT PAYMENT PROOFS (>30 DAYS)
    // ==========================================
    router.post('/system/purge-proofs', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const days = Math.max(1, parseInt(req.body?.days, 10) || 30);
            const cutoffDate = new Date(Date.now() - (days * 24 * 60 * 60 * 1000)).toISOString();

            db.all(
                `SELECT id, proof, timestamp, status 
                 FROM orders 
                 WHERE proof IS NOT NULL 
                   AND proof != '' 
                   AND LOWER(status) IN ('cobrado', 'anulado', 'paid', 'cancelled') 
                   AND timestamp <= ?`,
                [cutoffDate],
                async (err, rows) => {
                    if (err) {
                        return res.status(500).json({ error: err.message });
                    }

                    if (!rows || rows.length === 0) {
                        return res.json({
                            success: true,
                            purgedOrdersCount: 0,
                            deletedFilesCount: 0,
                            freedBytes: 0,
                            freedFormatted: '0 KB',
                            days,
                            message: 'No hay comprobantes antiguos pendientes de depuración en pedidos cobrados o anulados.'
                        });
                    }

                    let freedBytes = 0;
                    let deletedFilesCount = 0;
                    const uploadsDir = path.resolve(__dirname, '../uploads');
                    const orderIdsToUpdate = [];

                    for (const order of rows) {
                        orderIdsToUpdate.push(order.id);
                        if (order.proof && typeof order.proof === 'string') {
                            const clean = order.proof.startsWith('/') ? order.proof.slice(1) : order.proof;
                            const fullPath = path.resolve(__dirname, '..', clean);
                            if (fullPath.startsWith(uploadsDir) && fs.existsSync(fullPath)) {
                                try {
                                    const stat = fs.statSync(fullPath);
                                    if (stat.isFile()) {
                                        freedBytes += stat.size;
                                        fs.unlinkSync(fullPath);
                                        deletedFilesCount++;
                                    }
                                } catch (unlinkErr) {
                                    console.warn('[PURGE-PROOFS] Error al borrar archivo:', fullPath, unlinkErr.message);
                                }
                            }
                        }
                    }

                    const formatBytes = (bytes) => {
                        if (!bytes || bytes === 0) return '0 KB';
                        if (bytes < 1024) return `${bytes} B`;
                        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
                        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
                    };

                    // Nullify proofs in SQLite
                    const placeholders = orderIdsToUpdate.map(() => '?').join(',');
                    db.run(
                        `UPDATE orders SET proof = NULL WHERE id IN (${placeholders})`,
                        orderIdsToUpdate,
                        (updErr) => {
                            if (updErr) {
                                console.error('[PURGE-PROOFS] Error al actualizar órdenes en BD:', updErr);
                            }

                            // Invalidate cached system stats
                            cachedStats = null;
                            lastStatsFetch = 0;

                            console.log(`🧹 [PURGE-PROOFS] Liberados ${formatBytes(freedBytes)} (${deletedFilesCount} archivos borrados en ${orderIdsToUpdate.length} pedidos)`);

                            res.json({
                                success: true,
                                purgedOrdersCount: orderIdsToUpdate.length,
                                deletedFilesCount,
                                freedBytes,
                                freedFormatted: formatBytes(freedBytes),
                                days,
                                message: `Se liberaron ${formatBytes(freedBytes)} eliminando ${deletedFilesCount} comprobantes antiguos (> ${days} días).`
                            });
                        }
                    );
                }
            );
        } catch (error) {
            console.error('Error in /system/purge-proofs:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // ==========================================
    // REAL DASHBOARD AGGREGATED STATS (SQLite)
    // ==========================================
    let cachedDashboardStats = null;
    let lastDashboardFetch = 0;

    router.get('/dashboard/stats', verifyToken, requireRole(['admin', 'cajero']), async (req, res) => {
        const now = Date.now();
        // 5 seconds cache to avoid duplicate calls on socket bursts
        if (cachedDashboardStats && (now - lastDashboardFetch) < 5000) {
            return res.json(cachedDashboardStats);
        }

        try {
            const queryAll = (sql, params = []) => new Promise((resolve, reject) => {
                db.all(sql, params, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

            const [totalRows, todayRows, sevenDaysRevenue, sevenDaysWaiters, recentDishes] = await Promise.all([
                // 1. Total Histórico real
                queryAll(`
                    SELECT 
                        COUNT(*) as total,
                        SUM(CASE WHEN LOWER(COALESCE(payment, '')) = 'transferencia' THEN 1 ELSE 0 END) as transfer_count,
                        SUM(CASE WHEN LOWER(COALESCE(payment, '')) != 'transferencia' THEN 1 ELSE 0 END) as cash_count,
                        SUM(CASE WHEN status = 'Anulado' THEN 1 ELSE 0 END) as cancelled_count,
                        SUM(CASE WHEN status != 'Anulado' THEN 1 ELSE 0 END) as completed_count,
                        SUM(CASE WHEN type = 'Domicilio' THEN 1 ELSE 0 END) as delivery_count,
                        SUM(CASE WHEN type IN ('Recoger', 'Para Recoger') THEN 1 ELSE 0 END) as pickup_count,
                        SUM(CASE WHEN type NOT IN ('Domicilio', 'Recoger', 'Para Recoger') THEN 1 ELSE 0 END) as local_count
                    FROM orders
                `),
                // 2. Hoy (UTC-5 Colombia, con ventana de turno de 2 AM)
                queryAll(`
                    SELECT 
                        COUNT(CASE WHEN status != 'Anulado' THEN 1 END) as today_orders,
                        SUM(CASE WHEN status NOT IN ('Pendiente', 'Anulado') THEN total ELSE 0 END) as today_revenue,
                        SUM(CASE WHEN status NOT IN ('Pendiente', 'Anulado') AND LOWER(COALESCE(payment, '')) = 'transferencia' THEN total ELSE 0 END) as today_transfer,
                        SUM(CASE WHEN status NOT IN ('Pendiente', 'Anulado') AND LOWER(COALESCE(payment, '')) != 'transferencia' THEN total ELSE 0 END) as today_cash
                    FROM orders
                    WHERE date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) = date(strftime('%Y-%m-%d %H:%M:%S', 'now', '-5 hours', '-2 hours'))
                `),
                // 3. Ingresos últimos 7 días por fecha (UTC-5 Colombia, shift-aware)
                queryAll(`
                    SELECT 
                        date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) as day,
                        SUM(CASE WHEN status NOT IN ('Pendiente', 'Anulado') THEN total ELSE 0 END) as revenue
                    FROM orders
                    WHERE date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) >= date(strftime('%Y-%m-%d %H:%M:%S', 'now', '-5 hours', '-2 hours'), '-6 days')
                    GROUP BY day
                    ORDER BY day ASC
                `),
                // 4. Mesas atendidas por mesero últimos 7 días (UTC-5 Colombia, shift-aware)
                queryAll(`
                    SELECT 
                        COALESCE(NULLIF(waiterName, ''), 'Sin asignar') as waiter,
                        COUNT(*) as count
                    FROM orders
                    WHERE status != 'Anulado'
                      AND type = 'Local'
                      AND date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) >= date(strftime('%Y-%m-%d %H:%M:%S', 'now', '-5 hours', '-2 hours'), '-6 days')
                    GROUP BY waiter
                    ORDER BY count DESC
                `),
                // 5. Platos vendidos en los últimos 7 días y hoy
                queryAll(`
                    SELECT 
                        items, 
                        date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) as day
                    FROM orders
                    WHERE status != 'Anulado'
                      AND date(strftime('%Y-%m-%d %H:%M:%S', timestamp, '-5 hours', '-2 hours')) >= date(strftime('%Y-%m-%d %H:%M:%S', 'now', '-5 hours', '-2 hours'), '-6 days')
                `)
            ]);

            // Procesar platos más vendidos (7 días y hoy)
            const weeklyDishMap = {};
            const todayDishMap = {};
            
            // Current shift day in Colombia
            const shiftDateObj = new Date(Date.now() - (5 + 2) * 3600 * 1000);
            const todayStr = shiftDateObj.toISOString().split('T')[0];

            recentDishes.forEach(row => {
                let items = [];
                try {
                    items = typeof row.items === 'string' ? JSON.parse(row.items) : (row.items || []);
                } catch (e) {}

                const isOrderToday = row.day === todayStr;

                items.forEach(item => {
                    const name = item.name || 'Producto';
                    const qty = Number(item.qty || item.quantity) || 1;
                    const price = item.price || 0;

                    // 7 days
                    if (!weeklyDishMap[name]) weeklyDishMap[name] = { name, count: 0, price };
                    weeklyDishMap[name].count += qty;

                    // Today
                    if (isOrderToday) {
                        if (!todayDishMap[name]) todayDishMap[name] = { name, count: 0, price };
                        todayDishMap[name].count += qty;
                    }
                });
            });

            const topDishesWeekly = Object.values(weeklyDishMap).sort((a, b) => b.count - a.count);
            const topDishesToday = Object.values(todayDishMap).sort((a, b) => b.count - a.count);

            const result = {
                totals: totalRows[0] || {
                    total: 0, transfer_count: 0, cash_count: 0,
                    cancelled_count: 0, completed_count: 0,
                    delivery_count: 0, pickup_count: 0, local_count: 0
                },
                today: todayRows[0] || {
                    today_orders: 0, today_revenue: 0, today_transfer: 0, today_cash: 0
                },
                sevenDaysRevenue,
                sevenDaysWaiters,
                starDishWeekly: topDishesWeekly[0] || null,
                topDishesWeekly: topDishesWeekly.slice(0, 5),
                topDishesToday: topDishesToday.slice(0, 3)
            };

            cachedDashboardStats = result;
            lastDashboardFetch = now;
            res.json(result);
        } catch (error) {
            console.error('Error in /dashboard/stats:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // ==========================================
    // BACKUPS & SYSTEM INTEGRITY
    // ==========================================
    const { createBackup, getBackupList, backupsDir } = require('../utils/backupService');
    const { logAudit } = require('../utils/auditLogger');

    router.get('/backups', verifyToken, requireRole(['admin']), (req, res) => {
        const backups = getBackupList();
        res.json({ success: true, backups });
    });

    router.post('/backups', verifyToken, requireRole(['admin']), async (req, res) => {
        try {
            const backup = await createBackup('manual');
            logAudit('MANUAL_BACKUP_CREATED', req.user?.id, req.ip, { filename: backup.filename, size: backup.size });
            res.json({ success: true, message: 'Copia de seguridad creada exitosamente', backup });
        } catch (e) {
            res.status(500).json({ error: 'Error al generar la copia de seguridad: ' + e.message });
        }
    });

    router.get('/backups/download/:filename?', verifyToken, requireRole(['admin']), (req, res) => {
        const reqFilename = req.params.filename;
        let targetPath = null;

        if (reqFilename) {
            // Sanitize filename to avoid path traversal
            const clean = path.basename(reqFilename);
            targetPath = path.join(backupsDir, clean);
        } else {
            // Download the latest backup
            const list = getBackupList();
            if (list.length > 0) {
                targetPath = list[0].path;
            }
        }

        if (!targetPath || !fs.existsSync(targetPath)) {
            return res.status(404).json({ error: 'No se encontró la copia de seguridad solicitada.' });
        }

        const downloadName = path.basename(targetPath);
        logAudit('BACKUP_DOWNLOADED', req.user?.id, req.ip, { filename: downloadName });
        res.download(targetPath, downloadName);
    });

    // ==========================================
    // AUDIT LOGS (ANTIFRAUDE & CONTROL)
    // ==========================================
    router.get('/audit-logs', verifyToken, requireRole(['admin']), (req, res) => {
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
        const sql = `
            SELECT a.*, u.name as user_name, u.role as user_role
            FROM audit_logs a
            LEFT JOIN users u ON a.user_id = u.id
            WHERE COALESCE(a.user_id, '') NOT IN ('digidan_master_admin', 'master', 'digidanMasterAdmin')
              AND (u.name IS NULL OR (u.name != 'digidanMasterAdmin' AND u.name != 'digidan_master_admin'))
              AND (u.username IS NULL OR (u.username != 'digidanMasterAdmin' AND u.username != 'digidan_master_admin'))
              AND (CASE WHEN json_valid(a.details) THEN COALESCE(json_extract(a.details, '$.userName'), '') ELSE '' END) NOT IN ('digidanMasterAdmin', 'digidan_master_admin')
              AND (CASE WHEN json_valid(a.details) THEN COALESCE(json_extract(a.details, '$.username'), '') ELSE '' END) NOT IN ('digidanMasterAdmin', 'digidan_master_admin')
              AND (CASE WHEN json_valid(a.details) THEN COALESCE(json_extract(a.details, '$.authorizedBy'), '') ELSE '' END) NOT IN ('digidanMasterAdmin', 'digidan_master_admin')
            ORDER BY a.timestamp DESC
            LIMIT ?
        `;
        db.all(sql, [limit], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const parsed = rows.map(r => {
                let detailsObj = {};
                try { detailsObj = JSON.parse(r.details); } catch (_) { detailsObj = { raw: r.details }; }
                const parsedTs = parseOrderTimestamp(r.timestamp);
                if (detailsObj && typeof detailsObj === 'object' && detailsObj.originalDate) {
                    const parsedOrig = parseOrderTimestamp(detailsObj.originalDate);
                    if (parsedOrig) detailsObj.originalDate = parsedOrig.toISOString();
                }
                return {
                    ...r,
                    timestamp: parsedTs ? parsedTs.toISOString() : r.timestamp,
                    details: detailsObj
                };
            });
            res.json({ success: true, logs: parsed });
        });
    });

    return router;
};
