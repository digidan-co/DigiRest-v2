import { $, escapeHtml } from '../utils/helpers.js';
import { state } from '../core/state.js';
import { toast, showModalAlert, showConfirmModal } from '../components/ui.js';
import { ApiClient } from '../services/api-client.js';

export function setupCloseRegisterListeners() {
    const btnClose = $('btn-close-register');
    const modalPass = $('password-confirm-modal');
    const btnConfirmPass = $('btn-confirm-password-action');
    const inputPass = $('confirm-password-input');

    if (btnClose) {
        btnClose.addEventListener('click', () => {
            // 1. Confirm intention
            modalPass.classList.remove('hidden');
            inputPass.value = '';
            inputPass.focus();
        });
    }

    const btnCancelPass = $('btn-cancel-password-confirm');
    if (btnCancelPass) {
        btnCancelPass.addEventListener('click', () => {
            modalPass?.classList.add('hidden');
        });
    }

    if (modalPass) {
        modalPass.addEventListener('click', (e) => {
            if (e.target === modalPass) {
                modalPass.classList.add('hidden');
            }
        });
    }

    if (btnConfirmPass) {
        btnConfirmPass.addEventListener('click', async () => {
            const code = inputPass.value;
            if (!code) return toast("Ingresa tu contraseña", "error");

            // 2. Verify Password
            try {
                btnConfirmPass.disabled = true;
                btnConfirmPass.innerText = "Verificando...";

                // We use the auth logic here. Since we are already logged in, we know state.user.name.
                // We verify against backend to be sure.
                const valid = await verifyPassword(state.user.name, code);

                if (valid) {
                    modalPass.classList.add('hidden');
                    // 3. Start Close Process
                    performCloseRegister();
                } else {
                    toast("Contraseña incorrecta", "error");
                }
            } catch (e) {
                console.error(e);
                toast("Error verificando contraseña", "error");
            } finally {
                btnConfirmPass.disabled = false;
                btnConfirmPass.innerText = "Confirmar";
            }
        });
    }

    // Modal Action Listeners
    $('btn-export-daily')?.addEventListener('click', () => {
        window.open('/api/reports/daily-export?t=' + Date.now(), '_blank');
    });

    $('btn-print-daily')?.addEventListener('click', () => {
        printReport();
    });

    $('btn-finalize-day')?.addEventListener('click', async () => {
        const btn = $('btn-finalize-day');
        try {
            btn.innerText = 'Cerrando...';
            btn.disabled = true;

            // Recalculate to get the exact data to save
            const summary = calculateDailyStats();

            const now = new Date();
            // Send fecha in ISO YYYY-MM-DD so server date() works reliably
            const fecha = now.toISOString().split('T')[0];
            const hora = now.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });

            // Platos calculation
            const cantPlatos = summary.items.reduce((acc, item) => acc + item.qty, 0);

            const data = {
                fecha: fecha,
                hora: hora,
                cantidad_pedidos: summary.totalOrders,
                cantidad_platos: cantPlatos,
                total_anulados: summary.canceledItemsQty || 0,
                total_propinas: summary.totalTips || 0,
                total_descuentos: summary.totalDiscounts || 0,
                ingreso_efectivo: summary.totalCash,
                ingreso_transferencia: summary.totalTransfer,
                total_general: summary.totalSales,
                usuario: state.user ? state.user.name : 'Admin',
                total_domicilios: summary.totalDeliveryFees || 0
            };

            await ApiClient.post('/cierre-caja', data);

            $('daily-summary-modal').classList.add('hidden');
            $('congrats-modal').classList.remove('hidden');
        } catch (e) {
            console.error('Error saving cierre de caja:', e);
            toast("Error al guardar el cierre en la base de datos", "error");
        } finally {
            btn.innerText = 'Finalizar y Cerrar Sesión';
            btn.disabled = false;
        }
    });

    $('btn-logout-congrats')?.addEventListener('click', () => {
        // Clear session and reload
        localStorage.removeItem('pos_user');
        state.user = null;
        window.location.reload();
    });
}

async function verifyPassword(user, code) {
    try {
        const res = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ user, code })
        });
        if (res.ok) {
            const body = await res.json();
            // If the server generated a new token (e.g. expired session was silently replaced),
            // update ApiClient.token so subsequent API calls don't fail with SESSION_REPLACED.
            if (body.token) {
                ApiClient.setToken(body.token);
                localStorage.setItem('pos_token', body.token);
            }
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

function performCloseRegister() {
    // 0. Pre-check: verify no pending orders from today
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const allTodayOrders = [...(state.orders || []), ...(state.waiterOrders || [])];
    const pendingOrders = allTodayOrders.filter(o => {
        const orderDate = new Date(o.timestamp || o.date || 0);
        const isToday = orderDate >= today;
        const isPending = o.status !== 'Cobrado' && o.status !== 'Anulado';
        return isToday && isPending;
    });

    if (pendingOrders.length > 0) {
        // Build a summary of pending statuses
        const statusCounts = {};
        pendingOrders.forEach(o => {
            statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
        });
        const statusSummary = Object.entries(statusCounts)
            .map(([s, c]) => `${c} en "${s}"`)
            .join(', ');

        showConfirmModal(
            '⚠️ Pedidos Sin Cobrar',
            `Hay ${pendingOrders.length} pedido(s) del día que aún no están cobrados: ${statusSummary}. El resumen de cierre solo incluirá los pedidos "Cobrado". ¿Deseas cerrar de todas formas?`,
            () => doCloseRegister(), // Proceed
            null,
            'Cerrar de Todas Formas'
        );
        return; // Wait for confirmation
    }

    doCloseRegister();
}

function doCloseRegister() {
    // 1. Close Restaurant (API Call)
    if (state.restaurantData && state.config.isOpen) {
        // Clone data to avoid direct mutation issues before save
        const newData = { ...state.restaurantData, isOpen: false };

        ApiClient.post('/config', {
            key: 'dataRestaurant',
            value: newData
        }).then(() => {
            toast("Restaurante Cerrado", "success");
            // Optimistically update UI
            const chk = $('conf-is-open');
            if (chk) chk.checked = false;
        }).catch(err => {
            console.error(err);
            toast("Error cerrando restaurante", "error");
        });
    }

    // 2. Calculate Stats
    const summary = calculateDailyStats();

    // 2.b Fetch gastos for today and include in summary
    (async () => {
        try {
            const dateIso = new Date().toISOString().split('T')[0];
            const gastosRes = await ApiClient.get(`/gastos-dia?date=${dateIso}`);
            const gastosRows = gastosRes && gastosRes.data ? gastosRes.data : [];
            const totalGastos = gastosRows.reduce((s, g) => s + (parseFloat(g.valor) || 0), 0);
            summary.totalGastos = totalGastos;
            summary.adjustedTotal = (summary.totalSales || 0) - totalGastos;
        } catch (e) {
            console.error('Error fetching gastos for summary:', e);
            summary.totalGastos = 0;
            summary.adjustedTotal = (summary.totalSales || 0);
        } finally {
            // 3. Render Modal with gastos info
            renderSummaryModal(summary);
        }
    })();
}

function calculateDailyStats() {
    // Filter for TODAY's orders that are COMPLETED (Cobrado for Local, Entregado/Cobrado for General)
    // Or just all orders from today that generated revenue?
    // Generally "Cierre de Caja" implies counting money. So "Cobrado" is key.
    // However, for General orders "Entregado" might trigger payment later if COD, but usually we count sales.
    // Let's use the same logic as the Dashboard Widget for consistency.

    // Logic from admin-view.js updateDashboardStats:
    // General: Entregado or Cobrado
    // Local: Cobrado

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const isToday = (dateStr) => {
        const d = new Date(dateStr);
        return d >= today;
    };

    const validOrders = state.orders.filter(o => {
        if (!isToday(o.timestamp)) return false;
        if (o.type === 'Local') return o.status === 'Cobrado';
        return o.status === 'Entregado' || o.status === 'Cobrado';
    });

    // Also find canceled orders to count canceled plates
    const canceledOrders = state.orders.filter(o => {
        if (!isToday(o.timestamp)) return false;
        return o.status === 'Anulado';
    });

    let canceledItemsQty = 0;
    canceledOrders.forEach(order => {
        let items = [];
        try {
            items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        } catch (e) { items = []; }
        items.forEach(i => {
            canceledItemsQty += i.qty;
        });
    });

    // Aggregate Items
    const itemMap = new Map();
    let totalSales = 0;
    let totalCash = 0;
    let totalTransfer = 0;
    let totalTips = 0;
    let totalDiscounts = 0;

    const breakdown = {
        local: { count: 0, cash: 0, transfer: 0, total: 0 },
        general: { count: 0, cash: 0, transfer: 0, total: 0 }
    };

    validOrders.forEach(order => {
        totalSales += order.total;
        totalTips += parseFloat(order.tip) || 0;
        totalDiscounts += parseFloat(order.discount) || 0;

        // Payment Method Check (Case Insensitive just in case)
        const payment = (order.payment || 'Efectivo').toLowerCase();
        const isMixed = payment === 'mixto';
        const isTransfer = payment.includes('transferencia') || payment.includes('banco') || payment.includes('nequi') || payment.includes('daviplata');
        
        let cashAmt = 0;
        let transferAmt = 0;

        if (isMixed) {
            cashAmt = parseFloat(order.cash_amount) || 0;
            transferAmt = parseFloat(order.transfer_amount) || Math.max(0, order.total - cashAmt);
        } else if (isTransfer) {
            transferAmt = order.total;
        } else {
            cashAmt = order.total;
        }

        totalCash += cashAmt;
        totalTransfer += transferAmt;

        // Breakdown by type
        const typeGroup = order.type === 'Local' ? 'local' : 'general';
        breakdown[typeGroup].count += 1;
        breakdown[typeGroup].total += order.total;
        breakdown[typeGroup].cash += cashAmt;
        breakdown[typeGroup].transfer += transferAmt;

        // Parse items
        let items = [];
        try {
            items = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
        } catch (e) { items = []; }

        items.forEach(i => {
            if (itemMap.has(i.name)) {
                const existing = itemMap.get(i.name);
                existing.qty += i.qty;
                existing.total += (i.price * i.qty);
            } else {
                itemMap.set(i.name, {
                    name: i.name,
                    qty: i.qty,
                    total: i.price * i.qty
                });
            }
        });
    });

    // Convert map to array sorted by qty desc
    const itemsArray = Array.from(itemMap.values()).sort((a, b) => b.qty - a.qty);

    // Domicilios analysis
    const deliveryOrders = validOrders.filter(o => o.type === 'Domicilio');
    let totalDeliveryFees = 0;
    const driverStatsMap = new Map();

    deliveryOrders.forEach(o => {
        const fee = parseFloat(o.delivery_fee) || 0;
        totalDeliveryFees += fee;
        const driverName = (o.deliveryDriverName || 'Sin asignar').trim();
        if (!driverStatsMap.has(driverName)) {
            driverStatsMap.set(driverName, { name: driverName, count: 0, totalFee: 0, driverId: o.deliveryDriverId || '' });
        }
        const st = driverStatsMap.get(driverName);
        st.count += 1;
        st.totalFee += fee;
    });

    const driverBreakdown = Array.from(driverStatsMap.values());

    return {
        totalOrders: validOrders.length,
        totalSales: totalSales,
        totalCash: totalCash,
        totalTransfer: totalTransfer,
        totalTips: totalTips,
        totalDiscounts: totalDiscounts,
        breakdown: breakdown,
        items: itemsArray,
        canceledItemsQty: canceledItemsQty,
        totalDeliveryFees: totalDeliveryFees,
        deliveryOrdersCount: deliveryOrders.length,
        driverBreakdown: driverBreakdown
    };
}

function renderSummaryModal(data) {
    const list = $('summary-items-body');
    const totalCount = $('summary-total-count');
    const totalSales = $('summary-total-sales');
    const dateLabel = $('summary-date');

    // New fields
    const totalCashEl = $('summary-total-cash');
    const totalTransferEl = $('summary-total-transfer');
    const totalTipEl = $('summary-total-tip');
    const totalDiscountEl = $('summary-total-discount');

    const formatter = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', minimumFractionDigits: 0 });

    dateLabel.innerText = new Date().toLocaleDateString('es-CO', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    totalCount.innerText = data.totalOrders;
    totalSales.innerText = formatter.format(data.totalSales);

    if (totalCashEl) totalCashEl.innerText = formatter.format(data.totalCash);
    if (totalTransferEl) totalTransferEl.innerText = formatter.format(data.totalTransfer);
    if (totalTipEl) totalTipEl.innerText = formatter.format(data.totalTips || 0);
    if (totalDiscountEl) totalDiscountEl.innerText = formatter.format(data.totalDiscounts || 0);

    // Gastos and Adjusted Total
    const totalGastosEl = $('summary-total-gastos');
    const adjustedEl = $('summary-adjusted-total');
    let totalGastosVal = parseFloat(data.totalGastos || 0);
    let adjustedVal = parseFloat(data.adjustedTotal !== undefined ? data.adjustedTotal : ((data.totalSales || 0) - totalGastosVal));
    if (totalGastosEl) totalGastosEl.innerText = formatter.format(totalGastosVal);
    if (adjustedEl) adjustedEl.innerText = formatter.format(adjustedVal);

    list.innerHTML = data.items.map(i => `
        <tr>
            <td class="py-2 text-gray-700">${escapeHtml(i.name)}</td>
            <td class="py-2 text-center text-gray-600 font-bold">${i.qty}</td>
            <td class="py-2 text-right text-gray-800 font-bold">${formatter.format(i.total)}</td>
        </tr>
    `).join('');

    // Domicilios Section
    const deliveryTotalEl = $('summary-delivery-total');
    const deliveryCountEl = $('summary-delivery-count');
    const deliveryDescEl = $('summary-delivery-model-desc');
    const driversListEl = $('summary-delivery-drivers-list');
    const actionContainer = $('summary-delivery-action-container');
    const pendingAmountEl = $('summary-delivery-pending-amount');
    const btnLiquidateAll = $('btn-liquidate-all-drivers');

    const deliveryModel = state.restaurantData?.deliveryFeeModel || 'driver';
    const isDriverModel = deliveryModel === 'driver';
    const totalFee = data.totalDeliveryFees || 0;
    const delCount = data.deliveryOrdersCount || 0;

    if (deliveryTotalEl) deliveryTotalEl.innerText = formatter.format(totalFee);
    if (deliveryCountEl) deliveryCountEl.innerText = `${delCount} pedido${delCount === 1 ? '' : 's'}`;
    if (deliveryDescEl) {
        const modelDescriptions = {
            driver: 'Modelo: Domiciliarios Tercerizados (Liquidación como egreso de caja)',
            restaurant: 'Modelo: Domiciliarios Propios (Ingreso operativo directo del restaurante)',
            included: 'Modelo: Domicilio Incluido en el precio de los platos (Recargo $0)',
            disabled: 'Modelo: Sin servicio a domicilio (Solo Para Recoger / Local)'
        };
        deliveryDescEl.innerText = modelDescriptions[deliveryModel] || modelDescriptions.driver;
    }

    const gastosRows = data.gastosRows || [];

    // Helper to check if a driver was liquidated today
    const isDriverLiquidated = (dName) => {
        const needle = dName.toLowerCase();
        return gastosRows.some(g => {
            const desc = (g.descripcion || '').toLowerCase();
            return desc.includes('liquidación domicilios') && (desc.includes(needle) || desc.includes('todos'));
        });
    };

    let totalPendingFee = 0;
    const pendingDrivers = [];

    if (driversListEl) {
        if (!data.driverBreakdown || data.driverBreakdown.length === 0) {
            driversListEl.innerHTML = '<div class="text-xs text-gray-400 py-1 italic">No hay domicilios cobrados en este turno.</div>';
            if (actionContainer) actionContainer.classList.add('hidden');
        } else {
            driversListEl.innerHTML = data.driverBreakdown.map(d => {
                const isLiq = isDriverLiquidated(d.name);
                if (!isLiq) {
                    totalPendingFee += d.totalFee;
                    pendingDrivers.push(d);
                }

                let statusBadge = '';
                if (!isDriverModel) {
                    statusBadge = '<span class="text-[10px] font-bold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full border border-blue-200">Ingreso Restaurante</span>';
                } else if (isLiq) {
                    statusBadge = '<span class="text-[10px] font-bold text-green-700 bg-green-50 px-2 py-0.5 rounded-full border border-green-200 flex items-center gap-1"><i class="fas fa-check-circle text-[9px]"></i> Liquidado</span>';
                } else {
                    statusBadge = `
                        <button type="button" class="btn-liquidate-driver text-[10px] font-bold bg-orange-100 hover:bg-orange-200 text-orange-800 border border-orange-300 px-2.5 py-0.5 rounded-lg transition-colors cursor-pointer shadow-2xs"
                            data-name="${escapeHtml(d.name)}" data-amount="${d.totalFee}" data-count="${d.count}">
                            Liquidar
                        </button>
                    `;
                }

                return `
                    <div class="flex items-center justify-between p-2 rounded-xl bg-gray-50/70 border border-gray-100 text-xs">
                        <div class="flex items-center gap-2">
                            <span class="w-6 h-6 rounded-full bg-orange-100 text-orange-700 flex items-center justify-center text-[10px] font-bold">
                                <i class="fas fa-motorcycle text-[9px]"></i>
                            </span>
                            <div>
                                <span class="font-bold text-gray-800">${escapeHtml(d.name)}</span>
                                <span class="text-[10px] text-gray-400 ml-1">(${d.count} carrera${d.count > 1 ? 's' : ''})</span>
                            </div>
                        </div>
                        <div class="flex items-center gap-3">
                            <span class="font-black text-orange-700">${formatter.format(d.totalFee)}</span>
                            ${statusBadge}
                        </div>
                    </div>
                `;
            }).join('');

            if (actionContainer) {
                if (!isDriverModel || totalFee === 0) {
                    actionContainer.classList.add('hidden');
                } else {
                    actionContainer.classList.remove('hidden');
                    if (pendingAmountEl) pendingAmountEl.innerText = formatter.format(totalPendingFee);

                    if (btnLiquidateAll) {
                        btnLiquidateAll.disabled = pendingDrivers.length === 0;
                        btnLiquidateAll.innerHTML = pendingDrivers.length === 0
                            ? '<i class="fas fa-check-circle text-green-400 mr-1"></i> Todos Liquidados'
                            : '<i class="fas fa-hand-holding-usd mr-1"></i> Liquidar Todos';
                    }
                }
            }

            // Function to perform liquidation of one driver
            const doLiquidate = async (driverName, amount, count) => {
                try {
                    const dateIso = new Date().toISOString().split('T')[0];
                    await ApiClient.post('/cierre-caja/liquidar-domicilio', {
                        driverName,
                        amount,
                        count,
                        date: dateIso
                    });

                    toast(`Liquidación de ${driverName} registrada como egreso`, 'success');

                    // Refresh daily gastos
                    const gastosRes = await ApiClient.get(`/gastos-dia?date=${dateIso}`);
                    const newGastosRows = gastosRes?.data || [];
                    const newTotalGastos = newGastosRows.reduce((s, g) => s + (parseFloat(g.valor) || 0), 0);

                    data.gastosRows = newGastosRows;
                    data.totalGastos = newTotalGastos;
                    data.adjustedTotal = data.totalSales - newTotalGastos;

                    totalGastosVal = newTotalGastos;
                    adjustedVal = data.adjustedTotal;

                    if (totalGastosEl) totalGastosEl.innerText = formatter.format(totalGastosVal);
                    if (adjustedEl) adjustedEl.innerText = formatter.format(adjustedVal);

                    // Re-render modal to reflect new liquidation state
                    renderSummaryModal(data);
                } catch (err) {
                    console.error('Error liquidating driver:', err);
                    toast('Error al registrar liquidación: ' + (err.message || ''), 'error');
                }
            };

            // Attach listener to single driver liquidation buttons
            driversListEl.querySelectorAll('.btn-liquidate-driver').forEach(btn => {
                btn.onclick = (e) => {
                    e.stopPropagation();
                    const dName = btn.dataset.name;
                    const dAmount = parseFloat(btn.dataset.amount) || 0;
                    const dCount = parseInt(btn.dataset.count, 10) || 1;

                    showConfirmModal(
                        'Liquidar Domiciliario',
                        `¿Deseas registrar un egreso de caja por ${formatter.format(dAmount)} para liquidar a ${dName} (${dCount} pedido${dCount > 1 ? 's' : ''})?`,
                        () => doLiquidate(dName, dAmount, dCount),
                        null,
                        'Registrar Egreso'
                    );
                };
            });

            // Attach listener to liquidate all button
            if (btnLiquidateAll) {
                btnLiquidateAll.onclick = (e) => {
                    e.stopPropagation();
                    if (pendingDrivers.length === 0) return;

                    showConfirmModal(
                        'Liquidar Todos los Domiciliarios',
                        `¿Deseas registrar un egreso de caja por ${formatter.format(totalPendingFee)} para liquidar a todos los repartidores pendientes (${pendingDrivers.length})?`,
                        async () => {
                            for (const d of pendingDrivers) {
                                await doLiquidate(d.name, d.totalFee, d.count);
                            }
                        },
                        null,
                        'Liquidar Todos'
                    );
                };
            }
        }
    }

    $('daily-summary-modal').classList.remove('hidden');
}

async function printReport() {
    // Open window synchronously to avoid popup blockers
    const win = window.open('', '', 'width=350,height=650');
    if (!win) {
        toast("Ventana emergente bloqueada. Habilita los pop-ups para imprimir.", "error");
        return;
    }
    win.document.write('<body style="font-family: monospace; padding: 20px;">Cargando reporte...</body>');

    const data = calculateDailyStats();
    
    // Fetch Gastos
    let gastosRows = [];
    let totalGastos = 0;
    try {
        const dateIso = new Date().toISOString().split('T')[0];
        const gastosRes = await ApiClient.get(`/gastos-dia?date=${dateIso}`);
        gastosRows = gastosRes && gastosRes.data ? gastosRes.data : [];
        totalGastos = gastosRows.reduce((s, g) => s + (parseFloat(g.valor) || 0), 0);
    } catch (e) { console.error('Error fetching gastos for print:', e); }

    const formatter = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', minimumFractionDigits: 0 });
    const adjustedTotal = data.totalSales - totalGastos;

    win.document.open();
    win.document.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>Cierre de Caja</title>
            <style>
                @page {
                    margin: 0;
                    size: auto;
                }
                * {
                    box-sizing: border-box;
                    -webkit-print-color-adjust: exact !important;
                    print-color-adjust: exact !important;
                    color: #000000 !important;
                }
                body {
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
                    font-size: 12px;
                    line-height: 1.25;
                    font-weight: 600;
                    width: 100%;
                    max-width: 76mm;
                    margin: 0 auto;
                    padding: 3mm 4mm 0 4mm;
                    color: #000000 !important;
                }
                .text-center { text-align: center; }
                .text-right { text-align: right; }
                .bold { font-weight: 800; }
                .line { border-bottom: 1.5px dashed #000; margin: 5px 0; }
                table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
                td { padding: 2px 0; }
                .section-title { font-weight: 900; margin-top: 8px; text-transform: uppercase; }
                .cut-spacer { height: 30mm; display: block; }
            </style>
        </head>
        <body>
            <div class="text-center">
                <h3 style="margin:0; font-weight:900; font-size:15px">${state.config.name || 'RESTAURANTE'}</h3>
                <p style="margin:2px 0; font-weight:800">CIERRE DE CAJA</p>
                <p style="margin:2px 0">${new Date().toLocaleString('es-CO')}</p>
            </div>
            
            <div class="section-title">PLATOS VENDIDOS</div>
            <div class="line"></div>
            <table>
                <tr>
                    <td class="bold">Plato</td>
                    <td class="text-center bold">C</td>
                    <td class="text-right bold">T</td>
                </tr>
                <div class="line"></div>
                ${data.items.map(i => `
                    <tr>
                        <td>${escapeHtml(i.name).substring(0, 16)}</td>
                        <td class="text-center">${i.qty}</td>
                        <td class="text-right">${formatter.format(i.total)}</td>
                    </tr>
                `).join('')}
            </table>

            <div class="section-title">RESUMEN VENTAS</div>
            <div class="line"></div>
            <div style="display:flex; justify-content:space-between">
                <span>TOTAL PEDIDOS:</span>
                <span class="bold">${data.totalOrders}</span>
            </div>
            <div style="display:flex; justify-content:space-between">
                <span>VENTA BRUTA:</span>
                <span class="bold">${formatter.format(data.totalSales)}</span>
            </div>

            <div class="line"></div>
            <div style="display:flex; justify-content:space-between">
                <span>EFECTIVO FINAL:</span>
                <span>${formatter.format(data.totalCash)}</span>
            </div>
            <div style="display:flex; justify-content:space-between">
                <span>TRANSFERENCIA:</span>
                <span>${formatter.format(data.totalTransfer)}</span>
            </div>
            
            <!-- Propinas y Descuentos -->
            ${data.totalTips > 0 ? `
            <div style="display:flex; justify-content:space-between; margin-top: 5px;">
                <span>PROPINAS (+):</span>
                <span>${formatter.format(data.totalTips)}</span>
            </div>` : ''}
            ${data.totalDiscounts > 0 ? `
            <div style="display:flex; justify-content:space-between">
                <span>DESCUENTOS (-):</span>
                <span>${formatter.format(data.totalDiscounts)}</span>
            </div>` : ''}

            <!-- Gastos Día -->
            <div class="section-title">GASTOS DEL DÍA</div>
            <div class="line"></div>
            ${gastosRows.length === 0 ? '<div style="font-size: 10px;">Ningún gasto registrado</div>' : ''}
            ${gastosRows.map(g => `
                <div style="display:flex; justify-content:space-between; font-size: 11px;">
                    <span style="width:70%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
                        - ${escapeHtml(g.destino)} 
                    </span>
                    <span>${formatter.format(g.valor)}</span>
                </div>
                ${g.descripcion ? `<div style="font-size: 9px; padding-left: 10px; color: #555;">${escapeHtml(g.descripcion).substring(0, 30)}</div>` : ''}
            `).join('')}
            <div class="line"></div>
            <div style="display:flex; justify-content:space-between; color: red;">
                <span class="bold">TOTAL GASTOS:</span>
                <span class="bold">${formatter.format(totalGastos)}</span>
            </div>

            <!-- Recaudo Domicilios -->
            ${data.totalDeliveryFees > 0 ? `
            <div class="section-title">RECAUDO DOMICILIOS</div>
            <div class="line"></div>
            <div style="display:flex; justify-content:space-between; font-size: 11px;">
                <span>TOTAL RECAUDADO:</span>
                <span class="bold">${formatter.format(data.totalDeliveryFees)} (${data.deliveryOrdersCount} ped)</span>
            </div>
            <div style="font-size: 9px; color: #555; margin-bottom: 4px;">
                Modelo: ${({ driver: 'Tercerizado (Fondo Repartidores)', restaurant: 'Propio (Ingreso Operativo)', included: 'Incluido en Platos ($0)', disabled: 'Solo Recoger / Sin Domicilios' })[state.restaurantData?.deliveryFeeModel || 'driver'] || 'Tercerizado (Fondo Repartidores)'}
            </div>
            ${(data.driverBreakdown || []).map(d => `
                <div style="display:flex; justify-content:space-between; font-size: 10px;">
                    <span>• ${escapeHtml(d.name)} (${d.count} ped):</span>
                    <span>${formatter.format(d.totalFee)}</span>
                </div>
            `).join('')}
            ` : ''}

            <div class="line" style="margin-top: 15px;"></div>
            <div style="display:flex; justify-content:space-between; font-size: 14px;">
                <span class="bold">TOTAL AJUSTADO:</span>
                <span class="bold">${formatter.format(adjustedTotal)}</span>
            </div>
            <div class="line" style="margin-bottom: 15px;"></div>

            <!-- Desglose por tipo -->
            <div class="section-title">DESGLOSE POR TIPO</div>
            <div class="line"></div>
            
            <table style="font-size: 11px; margin-bottom: 5px;">
                <tr><td colspan="3" class="bold text-center">LOCAL / MESAS (${data.breakdown.local.count} ped)</td></tr>
                <tr>
                    <td>Efectivo:</td>
                    <td class="text-right">${formatter.format(data.breakdown.local.cash)}</td>
                </tr>
                <tr>
                    <td>Transf.:</td>
                    <td class="text-right">${formatter.format(data.breakdown.local.transfer)}</td>
                </tr>
                <tr>
                    <td class="bold">Subtotal:</td>
                    <td class="bold text-right">${formatter.format(data.breakdown.local.total)}</td>
                </tr>
            </table>

            <table style="font-size: 11px;">
                <tr><td colspan="3" class="bold text-center">DOMICILIOS/LLEVAR (${data.breakdown.general.count} ped)</td></tr>
                <tr>
                    <td>Efectivo:</td>
                    <td class="text-right">${formatter.format(data.breakdown.general.cash)}</td>
                </tr>
                <tr>
                    <td>Transf.:</td>
                    <td class="text-right">${formatter.format(data.breakdown.general.transfer)}</td>
                </tr>
                <tr>
                    <td class="bold">Subtotal:</td>
                    <td class="bold text-right">${formatter.format(data.breakdown.general.total)}</td>
                </tr>
            </table>

            <div class="line" style="margin-top: 15px;"></div>
            <div class="text-center" style="font-size: 10px; font-weight:700">--- FIN REPORTE ---</div>
            <div class="text-center" style="font-size: 10px; font-weight:700; margin-top: 4px;">DigiRest v2 - by Digidan.co</div>
            <!-- Espacio inferior para avance y corte en impresora térmica (feed margin) -->
            <div class="cut-spacer"></div>
            <script>
                // Short timeout to guarantee resources format properly
                setTimeout(() => {
                    window.print();
                    window.close();
                }, 500);
            </script>
        </body>
        </html>
    `);
    win.document.close();
}
