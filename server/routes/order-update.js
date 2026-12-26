const express = require('express');
const router = express.Router();
const db = require('../db');
const { verifyToken } = require('./auth');
const { upload, validateUploadedFile } = require('../middleware/upload');
const { validateOrderInput } = require('../middleware/validators');
const fs = require('fs');
const path = require('path');
const { processProof } = require('../utils/imageProcessor');
const { logAudit } = require('../utils/auditLogger');
const { isSameDayOrder } = require('../utils/date-helper');
const { verifyAdminCode, consumeAdminVerification } = require('../utils/admin-verifier');
const { notifyOrderStatusViaWhatsApp } = require('../services/aiCrmService');
const { notifyDeliveryOrderReadyPush } = require('../services/pushService');
const { getRestaurantDeliveryModel } = require('../utils/order-helper');

const STAFF_ORDER_ROOMS = ['admin', 'cajero', 'supervisor', 'chef', 'cocinero', 'mesero', 'waiter'];

module.exports = (io) => {
    // PUT /orders/:id - Update existing order (with optional proof upload)
    router.put('/orders/:id', verifyToken, upload.single('proof'), validateUploadedFile, validateOrderInput, async (req, res) => {
        const { id } = req.params;
        const { client, phone, address, notes, type, payment, status, table, items, proof, total } = req.body; // proof might be "" or "null" string
        
        const tip = parseFloat(req.body.tip) || 0;
        const discount = parseFloat(req.body.discount) || 0;
        const discount_reason = req.body.discount_reason || "";
        const deliveryModel = await getRestaurantDeliveryModel();
        const delivery_zone = (type === 'Domicilio' && deliveryModel === 'included')
            ? ''
            : (req.body.delivery_zone !== undefined ? String(req.body.delivery_zone).trim() : '');
        const delivery_fee = (type === 'Domicilio' && deliveryModel !== 'included' && deliveryModel !== 'disabled')
            ? Math.max(0, parseFloat(req.body.delivery_fee) || 0)
            : 0;

        const itemsJson = typeof items === 'string' ? items : JSON.stringify(items || []);

        // Get proof path if file was uploaded (compress server-side first)
        let newProofPath = req.file ? `/uploads/${req.file.filename}` : null;
        if (req.file) {
            try {
                const optimized = await processProof(req.file.path);
                newProofPath = '/uploads/' + path.basename(optimized);
            } catch (e) {
                console.error('Error compressing proof, using original:', e.message);
            }
        }

        // Check if we need to remove or replace the proof
        // If newProofPath exists -> Replace
        // If proof is explicitly empty string or "null" -> Remove
        const shouldRemoveProof = (proof === "" || proof === "null" || proof === null) && !newProofPath;
        const shouldReplaceProof = !!newProofPath;

        const account_id = req.body.account_id ? parseInt(req.body.account_id, 10) : null;
        const cash_amount = parseFloat(req.body.cash_amount) || 0;
        const transfer_amount = parseFloat(req.body.transfer_amount) || 0;
        const cash_account_id = req.body.cash_account_id ? parseInt(req.body.cash_account_id, 10) : null;
        const transfer_account_id = req.body.transfer_account_id ? parseInt(req.body.transfer_account_id, 10) : null;
        const payment_details = typeof req.body.payment_details === 'object' ? JSON.stringify(req.body.payment_details) : (req.body.payment_details || null);

        const proceedWithOrderUpdate = () => {
            let approvingAdmin = null;
            // First, get current order to see if there is an old file to delete
            db.get('SELECT proof, type, waiterId, waiterName, timestamp, status, delivery_zone, delivery_fee FROM orders WHERE id = ?', [id], async (err, currentOrder) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!currentOrder) return res.status(404).json({ error: 'Order not found' });

                if (type === 'Domicilio' && deliveryModel === 'disabled' && currentOrder.type !== 'Domicilio') {
                    return res.status(400).json({
                        error: 'Los pedidos a domicilio están deshabilitados actualmente. Selecciona Local o Para Recoger.',
                        code: 'DELIVERY_DISABLED'
                    });
                }

                const isSameDay = isSameDayOrder(currentOrder.timestamp);

                // Si se está cambiando el estado a Anulado o Cancelado
                if (status === 'Anulado' || status === 'Cancelado') {
                    if (!isSameDay) {
                        if (req.user?.role === 'admin') {
                            approvingAdmin = req.user.name;
                        } else {
                            const adminCode = req.body?.adminCode || req.headers['x-admin-code'];
                            const authCheck = await verifyAdminCode(adminCode);
                            if (authCheck.valid) {
                                approvingAdmin = authCheck.admin.name;
                            } else {
                                return res.status(403).json({
                                    error: 'Este pedido pertenece a una jornada ya cerrada (corte 11:59 p. m.). Solo un Administrador puede anular pedidos de días anteriores.'
                                });
                            }
                        }
                    }
                }

            // Handle file deletion
            if ((shouldRemoveProof || shouldReplaceProof) && currentOrder.proof) {
                const oldPathStr = currentOrder.proof;
                // Only delete if it looks like a local upload (starts with /uploads/) and not a placeholder or external link
                if (oldPathStr.startsWith('/uploads/')) {
                    const absolutePath = path.join(__dirname, '../../server', oldPathStr);
                    fs.unlink(absolutePath, (err) => {
                        if (err) console.error("Failed to delete old proof:", absolutePath, err.message);
                    });
                }
            }

            // Build SQL
            const completedClause = (status === 'Entregado' || status === 'Cobrado')
                ? ', completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)'
                : '';
            const statusUpdatedClause = (currentOrder.status !== status)
                ? ', status_updated_at = CURRENT_TIMESTAMP'
                : '';
            let sql, params;

            if (shouldReplaceProof) {
                // UPDATE with new file
                sql = `UPDATE orders SET 
                         client = ?, phone = ?, address = ?, notes = ?, 
                         type = ?, payment = ?, status = ?, tableNum = ?, items = ?, total = ?, tip = ?, discount = ?, discount_reason = ?,
                         account_id = ?, cash_amount = ?, transfer_amount = ?, cash_account_id = ?, transfer_account_id = ?, payment_details = ?,
                         delivery_zone = ?, delivery_fee = ?, proof = ?${completedClause}${statusUpdatedClause}
                         WHERE id = ?`;
                params = [client, phone, address, notes, type, payment, status, table, itemsJson, total, tip, discount, discount_reason, account_id, cash_amount, transfer_amount, cash_account_id, transfer_account_id, payment_details, delivery_zone, delivery_fee, newProofPath, id];
            } else if (shouldRemoveProof) {
                // UPDATE setting proof to NULL
                sql = `UPDATE orders SET 
                         client = ?, phone = ?, address = ?, notes = ?, 
                         type = ?, payment = ?, status = ?, tableNum = ?, items = ?, total = ?, tip = ?, discount = ?, discount_reason = ?,
                         account_id = ?, cash_amount = ?, transfer_amount = ?, cash_account_id = ?, transfer_account_id = ?, payment_details = ?,
                         delivery_zone = ?, delivery_fee = ?, proof = NULL${completedClause}${statusUpdatedClause}
                         WHERE id = ?`;
                params = [client, phone, address, notes, type, payment, status, table, itemsJson, total, tip, discount, discount_reason, account_id, cash_amount, transfer_amount, cash_account_id, transfer_account_id, payment_details, delivery_zone, delivery_fee, id];
            } else {
                // UPDATE without changing proof
                sql = `UPDATE orders SET 
                         client = ?, phone = ?, address = ?, notes = ?, 
                         type = ?, payment = ?, status = ?, tableNum = ?, items = ?, total = ?, tip = ?, discount = ?, discount_reason = ?,
                         account_id = ?, cash_amount = ?, transfer_amount = ?, cash_account_id = ?, transfer_account_id = ?, payment_details = ?,
                         delivery_zone = ?, delivery_fee = ?${completedClause}${statusUpdatedClause}
                         WHERE id = ?`;
                params = [client, phone, address, notes, type, payment, status, table, itemsJson, total, tip, discount, discount_reason, account_id, cash_amount, transfer_amount, cash_account_id, transfer_account_id, payment_details, delivery_zone, delivery_fee, id];
            }

            db.run(sql, params, function (err) {
                if (err) return res.status(500).json({ error: err.message });

                // Update customer profile if a real phone is present
                const isPlaceholderUpdatePhone = db.isPlaceholderCustomerPhone
                    ? db.isPlaceholderCustomerPhone(phone)
                    : (!phone || ['3000000000', '573000000000', '0000000000'].includes(String(phone).replace(/\D/g, '')));
                if (!isPlaceholderUpdatePhone) {
                    const custZone = (type === 'Domicilio' && delivery_zone) ? delivery_zone : '';
                    db.run(
                        `UPDATE customers SET 
                            address = COALESCE(NULLIF(?, ''), address),
                            delivery_zone = CASE WHEN ? != '' THEN ? ELSE delivery_zone END,
                            updated_at = CURRENT_TIMESTAMP 
                         WHERE phone = ?`,
                        [address || '', custZone, custZone, phone],
                        () => {}
                    );
                }

                // Construct updated data object
                const updateData = {
                    id,
                    ...req.body,
                    items: JSON.parse(itemsJson),
                    tip, discount, discount_reason,
                    delivery_zone,
                    delivery_fee,
                    proof: shouldReplaceProof ? newProofPath : (shouldRemoveProof ? null : currentOrder.proof),
                    waiterId: currentOrder.waiterId,
                    waiterName: currentOrder.waiterName
                };

                // Emisión deduplicada a salas autenticadas de personal
                const editRooms = [...STAFF_ORDER_ROOMS];
                if (currentOrder.waiterId) {
                    editRooms.push(`user_${currentOrder.waiterId}`);
                }
                if (type === 'Domicilio') {
                    editRooms.push('delivery', 'repartidor');
                }
                io.to(editRooms).emit('order_updated', updateData);
                io.to(editRooms).emit('order_status_update', updateData);
                io.to('tracker').emit('order_updated', { id, status: status || currentOrder.status, type: type || currentOrder.type });

                // Si el pedido se actualizó a Cobrado, emitir cashflow_updated para sincronizar arqueos y saldos
                if (status === 'Cobrado') {
                    io.to(['admin', 'cajero', 'supervisor']).emit('cashflow_updated', { type: 'order_updated', orderId: id });
                }

                if (status && status !== currentOrder.status) {
                    setImmediate(() => {
                        notifyOrderStatusViaWhatsApp({ id, client, phone, type }, status, io).catch((nErr) => {
                            console.warn('⚠️ [AI-CRM Status Notify]:', nErr.message);
                        });
                    });
                    if (
                        status === 'Terminado' &&
                        currentOrder.status !== 'En Reparto' &&
                        currentOrder.status !== 'En ruta' &&
                        String(type || currentOrder.type || '').trim().toLowerCase() === 'domicilio'
                    ) {
                        notifyDeliveryOrderReadyPush({
                            id,
                            client,
                            address,
                            delivery_zone,
                            type: type || currentOrder.type,
                            total
                        }).catch(() => {});
                    }
                }

                // Log audit for order edit
                const isExtemp = !isSameDayOrder(currentOrder.timestamp);
                const auditAction = isExtemp && (status === 'Anulado' || status === 'Cancelado') ? 'ORDER_CANCELLED_EXTEMPORARY' : 'ORDER_EDITED';
                const resolvedAuthorizedBy = approvingAdmin
                    || editApprovingAdmin
                    || (req.user?.role === 'admin' ? (req.user?.name || req.user?.username || 'Administrador') : null);
                logAudit(auditAction, req.user?.id || 'unknown', req.ip, {
                    orderId: id,
                    userName: req.user?.name || 'Usuario',
                    userRole: req.user?.role || 'N/A',
                    total: total || updateData.total || 0,
                    client: client || updateData.client || 'Cliente',
                    status: status,
                    extemporary: isExtemp,
                    originalDate: currentOrder.timestamp,
                    ...(resolvedAuthorizedBy ? { authorizedBy: resolvedAuthorizedBy } : {})
                });

                res.json({ message: 'Order updated', id });
            });
        });
        };

        let editApprovingAdmin = null;

        // Cajero edit authorization check (Strict Mode enforcement on server — never trust x-admin-verified)
        if (req.user?.role === 'cajero') {
            db.get("SELECT value FROM config WHERE key = 'dataRestaurant'", [], async (cfgErr, cfgRow) => {
                let cajeroCanEdit = true;
                if (cfgRow && cfgRow.value) {
                    try {
                        const parsed = JSON.parse(cfgRow.value);
                        if (parsed.cajeroCanEdit === false) cajeroCanEdit = false;
                    } catch (e) {}
                }

                if (!cajeroCanEdit) {
                    const grant = consumeAdminVerification(req.user.id);
                    if (grant.valid) {
                        editApprovingAdmin = grant.admin.name;
                        return proceedWithOrderUpdate();
                    }

                    const directCode = req.body?.adminCode || req.headers['x-admin-code'];
                    if (directCode) {
                        const directCheck = await verifyAdminCode(directCode, true);
                        if (directCheck.valid) {
                            editApprovingAdmin = directCheck.admin.name;
                            return proceedWithOrderUpdate();
                        }
                    }

                    return db.get(
                        "SELECT id, resolved_by_name FROM order_authorizations WHERE order_id = ? AND type = 'edit' AND status = 'approved' AND datetime(resolved_at, '+15 minutes') >= datetime('now') LIMIT 1",
                        [id],
                        (authErr, authRow) => {
                            if (authErr || !authRow) {
                                return res.status(403).json({
                                    error: 'La edición de pedidos por cajeros requiere autorización previa de un administrador o supervisor.'
                                });
                            }
                            editApprovingAdmin = authRow.resolved_by_name || null;
                            db.run("UPDATE order_authorizations SET status = 'consumed' WHERE id = ?", [authRow.id], () => {});
                            proceedWithOrderUpdate();
                        }
                    );
                }
                proceedWithOrderUpdate();
            });
            return;
        }

        proceedWithOrderUpdate();
    });


    // PATCH /orders/:id/toggle-item - Toggle item checked status
    router.patch('/orders/:id/toggle-item', verifyToken, (req, res) => {
        const { id } = req.params;
        const { itemIndex, checked, checkedQty, isWaiterOrder } = req.body; // use itemIndex now

        db.get('SELECT items, type, waiterId FROM orders WHERE id = ?', [id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row) return res.status(404).json({ error: 'Order not found' });

            let items = [];
            try {
                items = JSON.parse(row.items);
            } catch (e) {
                return res.status(500).json({ error: 'Invalid items data' });
            }

            // check bounds
            if (itemIndex === undefined || itemIndex < 0 || itemIndex >= items.length) {
                return res.status(404).json({ error: 'Item not found in order' });
            }

            if (checkedQty !== undefined) {
                // Support partial quantities
                items[itemIndex].checkedQty = Math.max(0, Math.min(checkedQty, items[itemIndex].qty));
                items[itemIndex].checked = items[itemIndex].checkedQty >= items[itemIndex].qty;
                items[itemIndex].checkedBy = items[itemIndex].checkedQty > 0 ? (req.user.name || 'Chef') : null;
            } else {
                // Fallback for simple boolean checked
                items[itemIndex].checked = checked; // bool
                items[itemIndex].checkedQty = checked ? items[itemIndex].qty : 0;
                items[itemIndex].checkedBy = checked ? (req.user.name || 'Chef') : null;
            }

            const itemsJson = JSON.stringify(items);

            db.run('UPDATE orders SET items = ? WHERE id = ?', [itemsJson, id], (err) => {
                if (err) return res.status(500).json({ error: err.message });

                db.get('SELECT * FROM orders WHERE id = ?', [id], (err, fullOrder) => {
                    if (!err && fullOrder) {
                        const orderData = {
                            ...fullOrder,
                            items: items,
                            displayDate: fullOrder.displayDate || new Date(fullOrder.timestamp).toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
                            table: fullOrder.tableNum
                        };

                        const toggleRooms = [...STAFF_ORDER_ROOMS];
                        if (orderData.waiterId) {
                            toggleRooms.push(`user_${orderData.waiterId}`);
                        }
                        io.to(toggleRooms).emit('order_updated', orderData);
                        io.to(toggleRooms).emit('order_status_update', orderData);
                        io.to(toggleRooms).emit('order_item_toggled', orderData);
                        io.to('tracker').emit('order_updated', { id: orderData.id, status: orderData.status, type: orderData.type });
                    }
                });

                res.json({ success: true, checked });
            });
        });
    });

    return router;
};
