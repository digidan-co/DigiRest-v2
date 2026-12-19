import { io as socketIoClient } from 'socket.io-client';
import { ApiClient } from './api-client.js';
import { OfflineDB } from './offline-db.js';
import { state } from '../core/state.js';
import { isSameDayOrder, getMsUntilNextColombiaMidnight, escapeHtml } from '../utils/helpers.js';
import { toast } from '../components/ui.js';

const DAY_SCOPED_VIEW_MODES = new Set(['waiter', 'chef', 'delivery']);

function attachDayScopedCutoff(viewMode, onCutoff) {
    if (!DAY_SCOPED_VIEW_MODES.has(viewMode)) return () => {};
    let midnightTimer = null;
    const schedule = () => {
        if (midnightTimer) clearTimeout(midnightTimer);
        midnightTimer = setTimeout(() => {
            clearOrdersFetchCache();
            onCutoff();
            schedule();
        }, getMsUntilNextColombiaMidnight());
    };
    const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            onCutoff();
        }
    };
    schedule();
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
        if (midnightTimer) {
            clearTimeout(midnightTimer);
            midnightTimer = null;
        }
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibility);
        }
    };
}

function resolveIo() {
    if (typeof socketIoClient === 'function') return socketIoClient;
    if (typeof window !== 'undefined' && typeof window.io === 'function') return window.io;
    return null;
}

function getStoredAuthToken() {
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_token') : null) ||
        (typeof window !== 'undefined' && window.ApiClient && ApiClient.getToken ? ApiClient.getToken() : null) ||
        null;
}

function getStoredUser() {
    let user = state.user;
    if (!user && typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('pos_user');
            if (raw) user = JSON.parse(raw);
        } catch (_) {}
    }
    return user;
}

// Shared authenticated socket singleton & room synchronizer
export function getSocket() {
    if (typeof window === 'undefined') return null;

    if (!window.socket) {
        const ioFn = resolveIo();
        if (!ioFn) return null;

        window.socket = ioFn({
            auth: (cb) => {
                cb({ token: getStoredAuthToken() });
            },
            transports: ['websocket', 'polling'],
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            reconnectionAttempts: Infinity,
            timeout: 20000,
            forceNew: false,
            upgrade: true
        });
    }

    if (window.socket && !window.socket._authListenersAttached) {
        window.socket._authListenersAttached = true;
        window.socket.on('connect', () => {
            authenticateSocket(window.socket);
        });
        window.socket.io?.on('reconnect', () => {
            authenticateSocket(window.socket);
        });
        window.socket.on('authenticated', () => {
            window.socket.authenticated = true;
        });
    }

    return window.socket;
}

export function authenticateSocket(targetSocket = null) {
    const sock = targetSocket || getSocket();
    if (!sock) return;

    const token = getStoredAuthToken();
    const user = getStoredUser();

    sock.auth = (cb) => {
        cb({ token: getStoredAuthToken() });
    };

    if (user && user.role && token) {
        sock.emit('authenticate', {
            token,
            role: user.role,
            userId: user.id
        });
    }

    // Tracker room is publicly accessible
    sock.emit('join_room', 'tracker');
}
window.authenticateSocket = authenticateSocket;

function normalizeOrderPayload(order) {
    if (!order || typeof order !== 'object') return order;
    const normalized = { ...order };
    if (order.items !== undefined) {
        if (typeof order.items === 'string') {
            try {
                const parsed = JSON.parse(order.items);
                normalized.items = Array.isArray(parsed) ? parsed : [];
            } catch (_) {
                normalized.items = [];
            }
        } else {
            normalized.items = Array.isArray(order.items) ? order.items : [];
        }
    }
    if (order.table === undefined && order.tableNum !== undefined) {
        normalized.table = order.tableNum;
    }
    return normalized;
}

function isAdminLikeRole() {
    const token = getStoredAuthToken();
    const user = getStoredUser();
    const role = String(user?.role || '').toLowerCase();
    return Boolean(token && ['admin', 'cajero', 'supervisor'].includes(role));
}

function isCompleteOrderPayload(order) {
    return Boolean(order && order.id && order.status && order.type && Array.isArray(order.items));
}

const _ordersFetchCache = new Map(); // endpoint -> { promise, data, timestamp }
const ORDERS_FETCH_COALESCE_MS = 500;

function clearOrdersFetchCache(endpoint = null) {
    if (endpoint) {
        _ordersFetchCache.delete(endpoint);
    } else {
        _ordersFetchCache.clear();
    }
}

function fetchOrdersCoalesced(fetchEndpoint, bypassCache = false) {
    const now = Date.now();
    const cached = _ordersFetchCache.get(fetchEndpoint);

    if (!bypassCache && cached) {
        if (cached.promise) {
            return cached.promise;
        }
        if (cached.data !== undefined && (now - cached.timestamp) < ORDERS_FETCH_COALESCE_MS) {
            return Promise.resolve(cached.data);
        }
    }

    const promise = ApiClient.get(fetchEndpoint, true)
        .then((res) => {
            _ordersFetchCache.set(fetchEndpoint, {
                promise: null,
                data: res,
                timestamp: Date.now()
            });
            return res;
        })
        .catch((err) => {
            console.warn('Background sync warning:', err);
            const cur = _ordersFetchCache.get(fetchEndpoint);
            if (cur && cur.promise === promise) {
                _ordersFetchCache.delete(fetchEndpoint);
            }
            return null;
        });

    _ordersFetchCache.set(fetchEndpoint, { promise, data: undefined, timestamp: now });
    return promise;
}

// Counter for generating temporary offline order IDs
let _offlineIdCounter = 0;

function generateOfflineId() {
    _offlineIdCounter++;
    return `OFF-${Date.now()}-${_offlineIdCounter}`;
}

export async function createOrder(orderData) {
    // Normalize item IDs: the server expects `id` to be the product UUID or combo UUID,
    // but the cart may store composite keys (productId_timestamp or combo_uuid_timestamp).
    if (Array.isArray(orderData.items)) {
        orderData.items = orderData.items.map(it => {
            let cleanId = it.productId;
            if (!cleanId || cleanId === 'combo') {
                if (it.is_combo && it.combo_id) {
                    cleanId = it.combo_id.startsWith('combo_') ? it.combo_id : `combo_${it.combo_id}`;
                } else if (String(it.id || '').startsWith('combo_') && it.id !== 'combo') {
                    const parts = String(it.id).split('_');
                    cleanId = parts.length >= 3 ? `${parts[0]}_${parts[1]}` : it.id;
                } else if (it.combo_items && it.combo_items.length > 0) {
                    cleanId = it.combo_id ? (it.combo_id.startsWith('combo_') ? it.combo_id : `combo_${it.combo_id}`) : (it.id && it.id !== 'combo' ? it.id : 'combo_dcbabea6-2b32-41be-a364-22ccb9fe84bf');
                } else {
                    cleanId = String(it.id || '').split('_')[0];
                }
            }
            return {
                ...it,
                id: cleanId,
                productId: cleanId
            };
        });
    }

    // Helper robusto para guardar localmente en IndexedDB ante modo offline o fallo de red
    const handleSaveOffline = async () => {
        let proofData = orderData.proof;
        if (orderData.proof instanceof File) {
            proofData = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = reject;
                reader.readAsDataURL(orderData.proof);
            });
        }
        const { proof, ...rest } = orderData;
        const tempId = generateOfflineId();
        const offlineOrder = {
            ...rest,
            proof: proofData,
            id: tempId,
            _offline: true,
            _synced: false,
            _createdAt: Date.now(),
            timestamp: new Date().toISOString(),
            items: typeof orderData.items === 'string' ? orderData.items : JSON.stringify(orderData.items)
        };
        await OfflineDB.saveOfflineOrder(offlineOrder);
        const enqueueBody = { ...rest, proof: proofData };
        await OfflineDB.enqueueRequest({
            url: '/orders',
            method: 'POST',
            body: enqueueBody,
            _offlineId: tempId
        });
        console.log(`💾 [OfflineOrder] Pedido guardado localmente en IndexedDB con ID: ${tempId}`);
        return tempId;
    };

    // Si ya estamos desconectados explícitamente, guardar local sin intentar red
    if (!navigator.onLine) {
        return await handleSaveOffline();
    }

    const hasFile = (orderData.proof instanceof File) || (orderData.proof instanceof Blob);
    try {
        if (hasFile) {
            const formData = new FormData();
            for (const key in orderData) {
                if (key === 'items') {
                    formData.append('items', JSON.stringify(orderData.items));
                } else if (key === 'proof') {
                    if (orderData.proof instanceof File) {
                        formData.append('proof', orderData.proof);
                    } else if (orderData.proof instanceof Blob) {
                        formData.append('proof', orderData.proof, 'comprobante.webp');
                    }
                } else if (typeof orderData[key] === 'object' && orderData[key] !== null) {
                    formData.append(key, JSON.stringify(orderData[key]));
                } else {
                    formData.append(key, orderData[key]);
                }
            }
            const res = await ApiClient.post('/orders', formData);
            if (res && res.offline) {
                return await handleSaveOffline();
            }
            return res.id;
        } else {
            const res = await ApiClient.post('/orders', orderData);
            if (res && res.offline) {
                return await handleSaveOffline();
            }
            return res.id;
        }
    } catch (err) {
        // Red inestable, timeout o servidor caído (Lie-Fi)
        console.warn('⚠️ Error de red o servidor al enviar pedido. Guardando automáticamente en IndexedDB:', err);
        return await handleSaveOffline();
    }
}

/**
 * Get all locally-saved offline orders, parsed for display.
 */
export async function getOfflineOrders() {
    try {
        const orders = await OfflineDB.getOfflineOrders();
        return orders.map(o => ({
            ...o,
            items: typeof o.items === 'string' ? JSON.parse(o.items) : (o.items || []),
            _offline: true
        }));
    } catch (e) {
        console.error("Error reading offline orders:", e);
        return [];
    }
}

/**
 * Remove an offline order from local storage (after successful sync).
 */
export async function removeOfflineOrder(tempId) {
    await OfflineDB.removeOfflineOrder(tempId);
}

export async function updateOrder(id, data) {
    // If updating status
    if (data.status) {
        // When offline, update locally first so the UI reflects the change immediately
        if (!navigator.onLine) {
            await updateOfflineOrderLocally(id, data);
        }
        
        // CRITICAL FIX: If the order has a temp ID (OFF- prefix), also update the queued POST body
        // so the order is created on the server with the correct status directly during sync.
        // Otherwise, the POST replays with the ORIGINAL status and everything depends on a
        // separate PUT request whose URL rewriting might fail.
        const isTempId = String(id).startsWith('OFF-');
        if (isTempId) {
            try {
                const queue = await OfflineDB.getQueue();
                const postEntry = queue.find(req =>
                    req.url === '/orders' &&
                    req.method === 'POST' &&
                    req._offlineId === id
                );
                if (postEntry && postEntry.body) {
                    // Merge cancel data into POST body so the server creates the order
                    // with 'Anulado' status and cancelReason directly
                    postEntry.body = { ...postEntry.body, ...data };
                    await OfflineDB.updateQueuedRequest(postEntry.id, { body: postEntry.body });
                    console.log(`🔄 Updated POST body for ${id} with:`, data);
                }
            } catch (e) {
                console.error("Error updating queued POST body for cancel:", e);
            }
            
            // If the order still has a temp ID and we're online, skip the PUT request.
            // The server doesn't know about this order yet (POST hasn't been replayed),
            // so the PUT would 404. The POST body update above is sufficient — during sync
            // the order will be created with the correct status directly.
            if (navigator.onLine) {
                console.log(`ℹ️ Skipping PUT for temp ID ${id} — POST body already updated with cancel data`);
                return { offline: false, message: 'Estado actualizado en POST pendiente' };
            }
        }
        
        // Enqueue the API request (ApiClient.put handles offline queue)
        return await ApiClient.put(`/orders/${id}/status`, { ...data });
    }
    // Generic update not fully implemented in backend yet, allowing status only for now
    console.warn("Update order generic not fully supported in backend yet");
}

/**
 * Update an offline order in IndexedDB and local state immediately.
 */
async function updateOfflineOrderLocally(id, data) {
    try {
        // 1. Update in IndexedDB offline_orders store
        const offlineOrders = await OfflineDB.getOfflineOrders();
        const dbIdx = offlineOrders.findIndex(o => o.id == id);
        if (dbIdx >= 0) {
            const updated = { ...offlineOrders[dbIdx], ...data };
            await OfflineDB.saveOfflineOrder(updated);
        }
        
        // 2. Update in local state (state.waiterOrders and state.orders)
        if (state.waiterOrders) {
            const waIdx = state.waiterOrders.findIndex(o => o.id == id);
            if (waIdx >= 0) {
                state.waiterOrders[waIdx] = { ...state.waiterOrders[waIdx], ...data };
            }
        }
        if (state.orders) {
            const oIdx = state.orders.findIndex(o => o.id == id);
            if (oIdx >= 0) {
                state.orders[oIdx] = { ...state.orders[oIdx], ...data };
            }
        }
        
        // 3. Dispatch event so listeners refresh the UI (reuses offline_sync_complete handler)
        window.dispatchEvent(new Event('offline_sync_complete'));
    } catch (e) {
        console.error("Error updating offline order locally:", e);
    }
}

export async function addItemsToOrder(orderId, items) {
    if (!orderId || !items || items.length === 0) return;
    return await ApiClient.post(`/orders/${orderId}/items`, { items });
}

export async function getOrder(id) {
    // Try API first with forceNetwork=true to bypass service worker cache
    // This ensures we get the latest data (especially proof) from the server
    try {
        const result = await ApiClient.get(`/orders/${id}`, true);
        if (result) return result;
    } catch (e) {
        // If offline or not found, try to find order locally
        console.warn("API fetch failed, trying local data:", e.message);
    }
    
    // Fallback: search in local state
    const localOrder = (state.waiterOrders || state.orders || []).find(o => o.id == id);
    if (localOrder) return localOrder;
    
    // Fallback: search in IndexedDB offline orders
    try {
        const offlineOrders = await getOfflineOrders();
        const found = offlineOrders.find(o => o.id == id);
        if (found) return found;
    } catch (dbErr) {
        console.error("Error searching offline orders:", dbErr);
    }
    
    return null;
}

export async function deleteOrder(id) {
    return await ApiClient.delete(`/orders/${id}`);
}

/* 
 * Replaces onSnapshot. 
 * Fetches initial state via API, then listens for socket events.
 */
export function listenToOrders(viewMode, callback) {
    let currentOrders = [];
    let syncSeq = 0;
    let syncTimer = null;

    // Helper to filter by type based on viewMode
    const applyTypeFilter = (orders) => {
        if (viewMode !== 'tracker' && viewMode !== 'admin') {
            return orders.filter(o => String(o.type || '').toLowerCase() !== 'local');
        }
        return orders;
    };

    const pushUpdate = () => {
        callback(filterOrders(applyTypeFilter(currentOrders), viewMode));
    };

    const runBackgroundSync = (bypassCache = false) => {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        if (viewMode === 'admin' && !isAdminLikeRole()) {
            return;
        }
        const mySeq = ++syncSeq;
        const fetchEndpoint = viewMode === 'admin' ? '/orders?all=true' : '/orders';
        Promise.all([
            fetchOrdersCoalesced(fetchEndpoint, bypassCache),
            getOfflineOrders()
        ]).then(([serverOrders, offlineOrders]) => {
            if (mySeq !== syncSeq) return;
            const raw = serverOrders === null
                ? currentOrders
                : (Array.isArray(serverOrders) ? serverOrders : (serverOrders?.orders || []));
            const seen = new Set();
            const merged = [];
            for (const o of [...(offlineOrders || []), ...raw]) {
                const normalized = normalizeOrderPayload(o);
                if (normalized && !seen.has(normalized.id)) {
                    seen.add(normalized.id);
                    merged.push(normalized);
                }
            }
            currentOrders = merged;
            pushUpdate();
        });
    };

    const scheduleBackgroundSync = (immediate = false, bypassCache = false) => {
        if (immediate) {
            runBackgroundSync(bypassCache);
            return;
        }
        syncSeq++;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            runBackgroundSync(bypassCache);
        }, 250);
    };

    // 1. Load initial data
    scheduleBackgroundSync(true, false);

    // 2. Socket.io listeners with instant in-memory sync + debounced HTTP reconciliation only when payload is partial
    const onNewOrder = (rawOrder) => {
        const order = normalizeOrderPayload(rawOrder);
        if (!order || !order.id) return;
        clearOrdersFetchCache();
        const isLocal = String(order.type || '').toLowerCase() === 'local';
        if (viewMode === 'tracker' || viewMode === 'admin' || !isLocal) {
            syncSeq++;
            const exists = currentOrders.some(o => o.id == order.id);
            if (!exists) {
                currentOrders.unshift(order);
                pushUpdate();
            }
            if (!isCompleteOrderPayload(order)) {
                scheduleBackgroundSync(false, true);
            }
        }
    };

    const onUpdate = (rawUpdateData) => {
        const updateData = normalizeOrderPayload(rawUpdateData);
        if (!updateData || !updateData.id) return;
        const idx = currentOrders.findIndex(o => o.id == updateData.id);
        const isLocal = String(updateData.type || '').toLowerCase() === 'local';
        let updatedInMemory = false;
        if (idx !== -1) {
            currentOrders[idx] = { ...currentOrders[idx], ...updateData };
            updatedInMemory = true;
        } else if (viewMode === 'tracker' || viewMode === 'admin' || (updateData.type && !isLocal)) {
            currentOrders.unshift(updateData);
            updatedInMemory = true;
        }
        if (updatedInMemory) {
            syncSeq++;
            pushUpdate();
        }
        const mergedTarget = idx !== -1 ? currentOrders[idx] : updateData;
        if (!isCompleteOrderPayload(mergedTarget)) {
            scheduleBackgroundSync(false, true);
        }
    };

    const onOrderUpdated = (rawUpdatedOrder) => {
        const updatedOrder = normalizeOrderPayload(rawUpdatedOrder);
        if (!updatedOrder || !updatedOrder.id) return;
        const idx = currentOrders.findIndex(o => o.id == updatedOrder.id);
        const isLocal = String(updatedOrder.type || '').toLowerCase() === 'local';
        let updatedInMemory = false;
        if (idx !== -1) {
            currentOrders[idx] = { ...currentOrders[idx], ...updatedOrder };
            updatedInMemory = true;
        } else if (viewMode === 'tracker' || viewMode === 'admin' || (updatedOrder.type && !isLocal)) {
            currentOrders.unshift(updatedOrder);
            updatedInMemory = true;
        }
        if (updatedInMemory) {
            syncSeq++;
            pushUpdate();
        }
        const mergedTarget = idx !== -1 ? currentOrders[idx] : updatedOrder;
        if (!isCompleteOrderPayload(mergedTarget)) {
            scheduleBackgroundSync(false, true);
        }
    };

    const onOrderDeleted = ({ id } = {}) => {
        if (id) {
            syncSeq++;
            currentOrders = currentOrders.filter(o => o.id != id);
            pushUpdate();
        }
        clearOrdersFetchCache();
        scheduleBackgroundSync(false, true);
    };

    const onNoteEvent = () => {
        clearOrdersFetchCache();
        scheduleBackgroundSync(false, true);
    };

    const onAuthOrRefresh = () => {
        clearOrdersFetchCache();
        scheduleBackgroundSync(true, false);
    };

    const sock = getSocket();
    if (sock) {
        sock.on('new_order', onNewOrder);
        sock.on('order_status_update', onUpdate);
        sock.on('order_updated', onOrderUpdated);
        sock.on('order_item_toggled', onOrderUpdated);
        sock.on('order_deleted', onOrderDeleted);
        sock.on('orders_cleaned', onOrderDeleted);
        sock.on('new_order_note', onNoteEvent);
        sock.on('order_note_updated', onNoteEvent);
        sock.on('order_note_deleted', onNoteEvent);
        sock.on('authenticated', onAuthOrRefresh);
        sock.on('connect', onAuthOrRefresh);
    }

    const onSyncComplete = () => {
        scheduleBackgroundSync(true);
    };
    window.addEventListener('offline_sync_complete', onSyncComplete);
    window.addEventListener('staff-orders-refresh', onAuthOrRefresh);
    const detachDayCutoff = attachDayScopedCutoff(viewMode, () => {
        currentOrders = currentOrders.filter(o => isSameDayOrder(o.timestamp || o.date || o._createdAt));
        pushUpdate();
    });

    // Return unsubscribe function
    return () => {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        detachDayCutoff();
        syncSeq++;
        const s = getSocket();
        if (s) {
            s.off('new_order', onNewOrder);
            s.off('order_status_update', onUpdate);
            s.off('order_updated', onOrderUpdated);
            s.off('order_item_toggled', onOrderUpdated);
            s.off('order_deleted', onOrderDeleted);
            s.off('orders_cleaned', onOrderDeleted);
            s.off('new_order_note', onNoteEvent);
            s.off('order_note_updated', onNoteEvent);
            s.off('order_note_deleted', onNoteEvent);
            s.off('authenticated', onAuthOrRefresh);
            s.off('connect', onAuthOrRefresh);
        }
        window.removeEventListener('offline_sync_complete', onSyncComplete);
        window.removeEventListener('staff-orders-refresh', onAuthOrRefresh);
    };
}

function filterOrders(orders, viewMode) {
    if (!orders) return [];
    const scoped = DAY_SCOPED_VIEW_MODES.has(viewMode)
        ? orders.filter(o => isSameDayOrder(o.timestamp || o.date || o._createdAt))
        : orders;
    if (viewMode === 'chef') {
        return scoped.filter(o => ['Pendiente', 'Recibido', 'En preparación'].includes(o.status));
    } else if (viewMode === 'delivery') {
        return scoped.filter(o => ['Terminado', 'En Reparto'].includes(o.status) && o.type === 'Domicilio');
    } else if (viewMode === 'waiter') {
        return scoped;
    } else if (viewMode === 'tracker') {
        return scoped.filter(o => {
            if (o.status === 'Anulado' || o.status === 'Cobrado') return false;
            if (o.status === 'Entregado' && o.type !== 'Domicilio') return false;
            return true;
        });
    } else if (viewMode === 'admin') {
        return scoped;
    }
    return scoped; // Default
}

// Listen to Waiter Orders (Local type only)
export function listenToWaiterOrders(viewMode, callback) {
    let currentWaiterOrders = [];
    let syncSeq = 0;
    let syncTimer = null;

    const pushUpdate = () => {
        callback(filterOrders(currentWaiterOrders.filter(o => String(o.type || '').toLowerCase() === 'local'), viewMode));
    };

    const runBackgroundWaiterSync = (bypassCache = false) => {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        if (viewMode === 'admin' && !isAdminLikeRole()) {
            return;
        }
        const mySeq = ++syncSeq;
        const fetchEndpoint = viewMode === 'admin' ? '/orders?all=true' : '/orders';
        Promise.all([
            fetchOrdersCoalesced(fetchEndpoint, bypassCache),
            getOfflineOrders()
        ]).then(([serverOrders, offlineOrders]) => {
            if (mySeq !== syncSeq) return;
            const raw = serverOrders === null
                ? currentWaiterOrders
                : (Array.isArray(serverOrders) ? serverOrders : (serverOrders?.orders || []));
            const localServer = raw.filter(o => String(o.type || '').toLowerCase() === 'local');
            const localOffline = (offlineOrders || []).filter(o => String(o.type || '').toLowerCase() === 'local');
            const seen = new Set();
            const merged = [];
            for (const o of [...localOffline, ...localServer]) {
                const normalized = normalizeOrderPayload(o);
                if (normalized && !seen.has(normalized.id)) {
                    seen.add(normalized.id);
                    merged.push(normalized);
                }
            }
            currentWaiterOrders = merged;
            pushUpdate();
        });
    };

    const scheduleBackgroundWaiterSync = (immediate = false, bypassCache = false) => {
        if (immediate) {
            runBackgroundWaiterSync(bypassCache);
            return;
        }
        syncSeq++;
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            runBackgroundWaiterSync(bypassCache);
        }, 250);
    };

    // 1. Load initial data - only Local orders (including offline orders)
    scheduleBackgroundWaiterSync(true, false);

    // 2. Listen for Socket.io events with instant in-memory sync + debounced HTTP reconciliation only when payload is partial
    const onNewOrder = (rawOrder) => {
        const order = normalizeOrderPayload(rawOrder);
        if (!order || !order.id) return;
        const isLocal = String(order.type || '').toLowerCase() === 'local';
        if (isLocal) {
            syncSeq++;
            const exists = currentWaiterOrders.some(o => o.id == order.id);
            if (!exists) {
                currentWaiterOrders.unshift(order);
                pushUpdate();
            }
            if (!isCompleteOrderPayload(order)) {
                scheduleBackgroundWaiterSync(false, true);
            }
        }
    };

    const onUpdate = (rawUpdateData) => {
        const updateData = normalizeOrderPayload(rawUpdateData);
        if (!updateData || !updateData.id) return;
        const idx = currentWaiterOrders.findIndex(o => o.id == updateData.id);
        const isLocal = String(updateData.type || '').toLowerCase() === 'local';
        let updatedInMemory = false;
        if (idx !== -1) {
            currentWaiterOrders[idx] = { ...currentWaiterOrders[idx], ...updateData };
            updatedInMemory = true;
        } else if (isLocal) {
            currentWaiterOrders.unshift(updateData);
            updatedInMemory = true;
        }
        if (updatedInMemory) {
            syncSeq++;
            pushUpdate();
        }
        const mergedTarget = idx !== -1 ? currentWaiterOrders[idx] : updateData;
        if (updatedInMemory && !isCompleteOrderPayload(mergedTarget)) {
            scheduleBackgroundWaiterSync(false, true);
        }
    };

    const onOrderUpdated = (rawUpdatedOrder) => {
        const updatedOrder = normalizeOrderPayload(rawUpdatedOrder);
        if (!updatedOrder || !updatedOrder.id) return;
        const idx = currentWaiterOrders.findIndex(o => o.id == updatedOrder.id);
        const isLocal = String(updatedOrder.type || '').toLowerCase() === 'local';
        let updatedInMemory = false;
        if (idx !== -1) {
            currentWaiterOrders[idx] = { ...currentWaiterOrders[idx], ...updatedOrder };
            updatedInMemory = true;
        } else if (isLocal) {
            currentWaiterOrders.unshift(updatedOrder);
            updatedInMemory = true;
        }
        if (updatedInMemory) {
            syncSeq++;
            pushUpdate();
        }
        const mergedTarget = idx !== -1 ? currentWaiterOrders[idx] : updatedOrder;
        if (updatedInMemory && !isCompleteOrderPayload(mergedTarget)) {
            scheduleBackgroundWaiterSync(false, true);
        }
    };

    const onOrderDeleted = ({ id } = {}) => {
        if (id) {
            syncSeq++;
            currentWaiterOrders = currentWaiterOrders.filter(o => o.id != id);
            pushUpdate();
        }
        clearOrdersFetchCache();
        scheduleBackgroundWaiterSync(false, true);
    };

    const onNoteEvent = () => {
        clearOrdersFetchCache();
        scheduleBackgroundWaiterSync(false, true);
    };

    const onAuthOrRefresh = () => {
        clearOrdersFetchCache();
        scheduleBackgroundWaiterSync(true, false);
    };

    const sock = getSocket();
    if (sock) {
        sock.on('new_order', onNewOrder);
        sock.on('order_status_update', onUpdate);
        sock.on('order_updated', onOrderUpdated);
        sock.on('order_item_toggled', onOrderUpdated);
        sock.on('order_deleted', onOrderDeleted);
        sock.on('orders_cleaned', onOrderDeleted);
        sock.on('new_order_note', onNoteEvent);
        sock.on('order_note_updated', onNoteEvent);
        sock.on('order_note_deleted', onNoteEvent);
        sock.on('authenticated', onAuthOrRefresh);
        sock.on('connect', onAuthOrRefresh);
    }

    const onSyncComplete = () => {
        scheduleBackgroundWaiterSync(true);
    };
    window.addEventListener('offline_sync_complete', onSyncComplete);
    window.addEventListener('staff-orders-refresh', onAuthOrRefresh);
    const detachDayCutoff = attachDayScopedCutoff(viewMode, () => {
        currentWaiterOrders = currentWaiterOrders.filter(o => isSameDayOrder(o.timestamp || o.date || o._createdAt));
        pushUpdate();
    });

    // Return unsubscribe function
    return () => {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }
        detachDayCutoff();
        syncSeq++;
        const s = getSocket();
        if (s) {
            s.off('new_order', onNewOrder);
            s.off('order_status_update', onUpdate);
            s.off('order_updated', onOrderUpdated);
            s.off('order_item_toggled', onOrderUpdated);
            s.off('order_deleted', onOrderDeleted);
            s.off('orders_cleaned', onOrderDeleted);
            s.off('new_order_note', onNoteEvent);
            s.off('order_note_updated', onNoteEvent);
            s.off('order_note_deleted', onNoteEvent);
            s.off('authenticated', onAuthOrRefresh);
            s.off('connect', onAuthOrRefresh);
        }
        window.removeEventListener('offline_sync_complete', onSyncComplete);
        window.removeEventListener('staff-orders-refresh', onAuthOrRefresh);
    };
}

export async function createWaiterOrder(orderData) {
    return createOrder(orderData);
}

export async function updateWaiterOrder(uid, data) {
    return updateOrder(uid, data);
}

export async function deleteWaiterOrder(uid) {
    return deleteOrder(uid);
}

// Cleanup - Delete oldest N orders by type
export async function manualCleanup(countLocal, countGeneral) {
    try {
        const result = await ApiClient.post('/orders/cleanup', {
            deleteCountLocal: countLocal,
            deleteCountGeneral: countGeneral
        });
        return result;
    } catch (error) {
        console.error("Cleanup error:", error);
        throw error;
    }
}

export async function getHistoryOrders(startDate, endDate) {
    if (!startDate && !endDate) {
        return await ApiClient.get('/orders');
    }

    // Colombia timezone: UTC-5 (300 minutes behind UTC)
    // Timestamps stored in DB are UTC, so we must convert the
    // user-selected Colombia local date to UTC for accurate comparison.
    const COLOMBIA_OFFSET_MS = 5 * 60 * 60 * 1000; // 5 hours in ms

    let start, end;
    if (startDate) {
        const [y, m, d] = startDate.split('-').map(Number);
        // Colombia midnight (00:00:00 COT) = UTC 05:00:00
        start = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0) + COLOMBIA_OFFSET_MS);
    }
    if (endDate) {
        const [y, m, d] = endDate.split('-').map(Number);
        // Colombia 23:59:59 COT = UTC next-day 04:59:59
        end = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999) + COLOMBIA_OFFSET_MS);
    }

    // Helper to format date as YYYY-MM-DD HH:mm:ss for SQL (using UTC values
    // since DB stores UTC times)
    const formatDateForSQL = (date) => {
        const pad = (n) => n.toString().padStart(2, '0');
        const y = date.getUTCFullYear();
        const mo = date.getUTCMonth() + 1;
        const d = date.getUTCDate();
        const h = date.getUTCHours();
        const mi = date.getUTCMinutes();
        const s = date.getUTCSeconds();
        return `${y}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(s)}`;
    };

    // Buffer Strategy: Request +/- 2 days from backend to cover any edge cases
    const bufferStart = new Date(start.getTime() - 2 * 24 * 60 * 60 * 1000);
    const bufferEnd = new Date(end.getTime() + 2 * 24 * 60 * 60 * 1000);

    const fromParam = formatDateForSQL(bufferStart);
    const toParam = formatDateForSQL(bufferEnd);

    // Fetch wide range
    const query = `?limit=10000&from=${encodeURIComponent(fromParam)}&to=${encodeURIComponent(toParam)}`;

    try {
        const orders = await ApiClient.get(`/orders${query}`);
        console.log(`🔍 [Buffer] Requested from ${fromParam} to ${toParam}`);

        if (!orders || orders.length === 0) {
            console.log('❌ Backend returned 0 orders from buffer');
            return [];
        }

        console.log(`✅ Backend returned ${orders.length} orders. Filtering client-side...`);

        // Filter strictly client-side with safe parsing
        const filtered = orders.filter(o => {
            if (!o.timestamp) return false;

            let orderDate;
            try {
                // The backend appends 'Z' to SQLite timestamps (e.g. "2025-02-25 21:07:33Z")
                // which causes the trailing "Z" on the seconds component (e.g. "33Z")
                // to result in NaN when used in new Date(y, m, d, h, min, "33Z").
                // FIX: strip the 'Z', normalize 'T' separator, then parse with Date.UTC()
                // so that the result is always a UTC-based Date object.
                const raw = o.timestamp
                    .replace('T', ' ')    // normalize "2025-02-25T21:07:33.000Z" → "2025-02-25 21:07:33.000Z"
                    .replace(/Z$/i, '');  // strip trailing Z; timestamps ARE stored as UTC

                // Split on any non-numeric run (handles -, space, :, . for milliseconds)
                const parts = raw.split(/\D+/);

                if (parts.length >= 6) {
                    // Use Date.UTC to interpret as UTC (not browser local time)
                    const utcMs = Date.UTC(
                        parseInt(parts[0]),      // year
                        parseInt(parts[1]) - 1,  // month (0-indexed)
                        parseInt(parts[2]),      // day
                        parseInt(parts[3]),      // hours (UTC)
                        parseInt(parts[4]),      // minutes
                        parseInt(parts[5])       // seconds (parseInt handles any trailing chars)
                    );
                    orderDate = new Date(utcMs);
                } else {
                    // Fallback for unexpected formats
                    orderDate = new Date(o.timestamp);
                }
            } catch (e) {
                console.warn('Date parse error:', o.timestamp);
                return false;
            }

            if (isNaN(orderDate.getTime())) {
                console.warn('Invalid date parsed from timestamp:', o.timestamp);
                return false;
            }

            // Debug sample of parsed dates
            if (Math.random() < 0.05) {
                console.log(`FYI: Parsed "${o.timestamp}" → ${orderDate.toLocaleString('es-CO', { timeZone: 'America/Bogota' })}`);
            }

            // Both orderDate (UTC) and start/end (UTC-corrected) use getTime() → valid UTC comparison
            return orderDate.getTime() >= start.getTime() && orderDate.getTime() <= end.getTime();
        });

        console.log(`✅ Final filtered count: ${filtered.length}`);
        return filtered;

    } catch (e) {
        console.error("History fetch error:", e);
        return [];
    }
}

export async function toggleOrderItem(orderId, itemIndex, checked, checkedQty) {
    const payload = { itemIndex };
    if (checkedQty !== undefined) {
        payload.checkedQty = checkedQty;
    } else {
        payload.checked = checked;
    }
    return await ApiClient.patch(`/orders/${orderId}/toggle-item`, payload);
}

const _comandaInFlight = new Set();

export async function toggleOrderComandaPrinted(orderId, printed) {
    if (!orderId || _comandaInFlight.has(orderId)) return null;
    _comandaInFlight.add(orderId);
    try {
        const body = printed === undefined ? {} : { printed: Boolean(printed) };
        const res = await ApiClient.patch(`/orders/${encodeURIComponent(orderId)}/comanda-printed`, body);
        const updated = res?.order ? normalizeOrderPayload(res.order) : null;
        if (updated) {
            [state.orders, state.waiterOrders].forEach((list) => {
                if (!Array.isArray(list)) return;
                const idx = list.findIndex((o) => o.id == updated.id);
                if (idx !== -1) {
                    list[idx] = { ...list[idx], ...updated };
                }
            });
            clearOrdersFetchCache();
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('orders-updated', { detail: { order: updated } }));
            }
        }
        return updated;
    } finally {
        _comandaInFlight.delete(orderId);
    }
}

export function renderComandaBadgeHtml(order, extraClass = '') {
    if (!order || order._offline) return '';
    const isPrinted = Boolean(order.comanda_printed);
    const nextState = isPrinted ? 'false' : 'true';
    const byInfo = isPrinted && order.comanda_printed_by ? ` por ${escapeHtml(order.comanda_printed_by)}` : '';
    const title = isPrinted
        ? `Comanda impresa${byInfo} · Clic para desmarcar`
        : 'Pendiente por imprimir comanda · Clic para marcar como impresa';
    const cls = isPrinted
        ? 'bg-emerald-50 text-emerald-700 border border-emerald-300 hover:bg-emerald-100 px-2'
        : 'bg-gray-50 text-gray-400 border border-gray-200 hover:bg-amber-50 hover:text-amber-600 hover:border-amber-300 px-1.5';
    const iconHtml = isPrinted
        ? '<i class="fas fa-print text-[10px]"></i><i class="fas fa-check text-[8.5px]"></i>'
        : '<i class="fas fa-print text-[10px]"></i>';

    return `<button type="button" onclick="event.stopPropagation(); window.toggleOrderComandaPrinted && window.toggleOrderComandaPrinted('${escapeHtml(order.id)}', ${nextState})" class="inline-flex items-center justify-center gap-1 py-0.5 rounded-full font-bold transition-all active:scale-95 cursor-pointer shrink-0 ${cls} ${extraClass}" title="${title}" aria-label="${title}">${iconHtml}</button>`;
}

export async function markOrderComandaPrintedAuto(order) {
    if (!order || !order.id || order._offline || String(order.id).startsWith('OFFLINE-') || order.comanda_printed) {
        return null;
    }
    try {
        const updated = await toggleOrderComandaPrinted(order.id, true);
        if (updated) {
            order.comanda_printed = true;
            order.comanda_printed_at = updated.comanda_printed_at;
            order.comanda_printed_by = updated.comanda_printed_by;
            toast(`Comanda #${order.id} marcada como impresa`, 'success');
        }
        return updated;
    } catch (err) {
        console.warn('No se pudo marcar automáticamente la comanda como impresa:', err);
        return null;
    }
}

if (typeof window !== 'undefined') {
    window.markOrderComandaPrintedAuto = markOrderComandaPrintedAuto;
    window.toggleOrderComandaPrinted = async (orderId, nextPrinted) => {
        try {
            const updated = await toggleOrderComandaPrinted(orderId, nextPrinted);
            if (updated) {
                toast(
                    updated.comanda_printed ? `Comanda #${orderId} marcada como impresa` : `Marca de comanda retirada en #${orderId}`,
                    updated.comanda_printed ? 'success' : 'info'
                );
            }
        } catch (err) {
            toast(err?.message || 'No se pudo actualizar el estado de la comanda', 'error');
        }
    };
}
