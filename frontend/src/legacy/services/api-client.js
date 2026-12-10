import { OfflineDB } from './offline-db.js';
import { showModalAlert } from '../components/ui.js';
import { state } from '../core/state.js';

// API Client for POS Backend
const API_URL = '/api';

/**
 * Structured error logging helper.
 * Captures request/response details for proactive debugging.
 * @param {string} method - HTTP method
 * @param {string} endpoint - API endpoint
 * @param {any} body - Request body (sanitized for logging)
 * @param {Response} res - Fetch Response object
 * @param {string} bodyText - Error response body as text
 */
function logApiError(method, endpoint, body, res, bodyText) {
    const user = (typeof window !== 'undefined' && window.state && window.state.user)
        ? { id: window.state.user.id, role: window.state.user.role }
        : null;

    // Sanitize body for logging (remove sensitive fields, don't log raw binary)
    let safeBody = body;
    if (body instanceof FormData) {
        safeBody = '[FormData]';
    } else if (typeof body === 'object' && body !== null) {
        safeBody = { ...body };
        // Redact sensitive fields
        if (safeBody.code) safeBody.code = '***';
        if (safeBody.password) safeBody.password = '***';
    }

    console.error(
        `[API_ERROR] ${new Date().toISOString()} | ${method} ${endpoint}` +
        ` | ${res.status} ${res.statusText}` +
        (user ? ` | user=${user.id} role=${user.role}` : '') +
        ` | body=${JSON.stringify(safeBody)}` +
        ` | response=${bodyText}`
    );
}

/**
 * Handle SESSION_REPLACED error: show alert and force logout.
 * Parses the response body to detect the SESSION_REPLACED error code.
 * @param {Response} res - Fetch Response object
 * @param {string} bodyText - Raw response body text
 * @returns {boolean} true if session was replaced (caller should stop processing)
 */
function handleSessionReplaced(res, bodyText) {
    if (res.status === 401) {
        try {
            const parsed = JSON.parse(bodyText);
            if (parsed.code === 'SESSION_REPLACED') {
                console.warn('SESSION_REPLACED: Another login occurred with these credentials.');
                localStorage.removeItem('pos_token');
                localStorage.removeItem('pos_user');
                // Show styled modal before reloading
                showModalAlert(
                    'Sesión Reemplazada',
                    'Tu sesión ha sido reemplazada porque otro usuario inició sesión con tus mismas credenciales. Serás redirigido al inicio.',
                    'warning'
                );
                setTimeout(() => {
                    window.location.reload();
                }, 3000);
                return true;
            }
        } catch (e) {
            // Not JSON, ignore (regular 401 error)
        }
    }
    return false;
}

function isOfflineQueueable(endpoint) {
    return typeof endpoint === 'string' && endpoint.startsWith('/orders');
}

function resolveTimeoutMs(endpoint, options = {}) {
    if (Number(options?.timeoutMs) > 0) return Number(options.timeoutMs);
    if (typeof endpoint === 'string' && endpoint.startsWith('/ai-crm/')) return 45000;
    return 8000;
}

export const ApiClient = {
    token: (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_token') : null),
    _isSyncing: false,

    getToken() {
        if (!this.token && typeof localStorage !== 'undefined') {
            this.token = localStorage.getItem('pos_token') || null;
        }
        return this.token;
    },

    getHeaders() {
        const headers = { 'Content-Type': 'application/json' };
        const currentToken = this.getToken();
        if (currentToken) {
            headers['Authorization'] = `Bearer ${currentToken}`;
        }
        return headers;
    },

    setToken(token) {
        this.token = token;
        if (token) localStorage.setItem('pos_token', token);
        else localStorage.removeItem('pos_token');
    },

    async handleResponse(res, method = 'GET', endpoint = '', body = undefined) {
        if (!res.ok) {
            const bodyText = await res.text();
            logApiError(method, endpoint, body, res, bodyText);
            // Check if session was replaced by another login
            if (handleSessionReplaced(res, bodyText)) {
                throw new Error("Sesión reemplazada");
            }
            if (res.status === 401) {
                // Token expired or invalid (not SESSION_REPLACED)
                console.warn("Session expired. Logging out...");
                localStorage.removeItem('pos_token');
                localStorage.removeItem('pos_user');
                window.location.reload(); // Reload to reset state to login
                throw new Error("Sesión expirada");
            }
            throw new Error(bodyText);
        }
        return res.json();
    },

    async get(endpoint, forceNetwork = false) {
        const currentToken = this.getToken();
        const isProtectedEndpoint = endpoint.startsWith('/admin') ||
            endpoint.startsWith('/cierre-caja') ||
            endpoint.startsWith('/gastos-dia') ||
            endpoint.startsWith('/inventory') ||
            endpoint.startsWith('/customers') ||
            endpoint.startsWith('/users');

        if (isProtectedEndpoint && !currentToken) {
            return null;
        }

        // Endpoints cacheables para navegación sin conexión
        const isCacheable = endpoint.startsWith('/products') ||
            endpoint.startsWith('/categories') ||
            endpoint.startsWith('/toppings') ||
            endpoint.startsWith('/delivery-zones') ||
            endpoint.startsWith('/config');

        // Si estamos explícitamente offline y es cacheable, devolver de inmediato desde IndexedDB
        if (!navigator.onLine && isCacheable) {
            const cached = await OfflineDB.getCache(endpoint);
            if (cached) {
                console.log(`📦 [ApiClient] Servido desde caché local IndexedDB: ${endpoint}`);
                return cached;
            }
        }

        let url = `${API_URL}${endpoint}`;
        if (forceNetwork) {
            const separator = url.includes('?') ? '&' : '?';
            url += `${separator}_t=${Date.now()}`;
        }

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 7000);

            const res = await fetch(url, {
                headers: this.getHeaders(),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            const data = await this.handleResponse(res, 'GET', endpoint);

            // Handle paginated response from /orders endpoint
            const resultData = (endpoint.startsWith('/orders') && data.orders && Array.isArray(data.orders))
                ? data.orders
                : data;

            // Guardar copia local en IndexedDB para disponibilidad offline
            if (isCacheable && resultData) {
                OfflineDB.setCache(endpoint, resultData).catch(e => console.warn('Cache write notice:', e));
            }

            return resultData;
        } catch (fetchErr) {
            // Si la red falló o dio timeout, verificar si tenemos datos en IndexedDB
            if (isCacheable) {
                const cached = await OfflineDB.getCache(endpoint);
                if (cached) {
                    console.warn(`⚠️ [ApiClient] Red inaccesible. Usando catálogo en caché para: ${endpoint}`);
                    return cached;
                }
            }
            throw fetchErr;
        }
    },

    async post(endpoint, body, options = {}) {
        const isFormData = body instanceof FormData;
        const timeoutMs = resolveTimeoutMs(endpoint, options);

        if (!navigator.onLine) {
            if (isOfflineQueueable(endpoint)) {
                if (isFormData) throw new Error("No se pueden subir archivos sin conexión.");
                if (endpoint === '/orders') {
                    // createOrder handles its own offline persistence with _offlineId and offline_orders store to avoid duplicates
                    return { offline: true, message: 'Operación guardada localmente. Se sincronizará al conectar.' };
                }
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'POST', body });
                return { offline: true, message: 'Operación guardada localmente. Se sincronizará al conectar.' };
            }
            throw new Error("No hay conexión con el servidor.");
        }

        const headers = this.getHeaders();
        if (isFormData) delete headers['Content-Type']; // Let browser set boundary

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            const res = await fetch(`${API_URL}${endpoint}`, {
                method: 'POST',
                headers,
                body: isFormData ? body : JSON.stringify(body),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!res.ok) {
                const bodyText = await res.text();
                logApiError('POST', endpoint, body, res, bodyText);
                if (handleSessionReplaced(res, bodyText)) {
                    throw new Error("Sesión reemplazada");
                }
                throw new Error(bodyText);
            }
            return res.json();
        } catch (networkErr) {
            const isNetworkFailure = networkErr.name === 'AbortError' ||
                networkErr.message?.includes('Failed to fetch') ||
                networkErr.message?.includes('NetworkError') ||
                networkErr.name === 'TypeError';

            if (isNetworkFailure && !isFormData && isOfflineQueueable(endpoint)) {
                if (endpoint === '/orders') {
                    // createOrder handles its own offline persistence with _offlineId and offline_orders store to avoid duplicates
                    return { offline: true, message: 'Fallo de red: Operación guardada localmente.' };
                }
                console.warn(`⚠️ Fallo de conexión en POST ${endpoint}. Guardando en cola offline...`);
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'POST', body });
                return { offline: true, message: 'Fallo de red: Operación guardada localmente.' };
            }
            throw networkErr;
        }
    },

    async put(endpoint, body, options = {}) {
        const isFormData = body instanceof FormData;
        const timeoutMs = resolveTimeoutMs(endpoint, options);

        if (!navigator.onLine) {
            if (isOfflineQueueable(endpoint)) {
                if (isFormData) throw new Error("No se pueden subir archivos sin conexión.");
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'PUT', body });
                return { offline: true, message: 'Operación guardada localmente.' };
            }
            throw new Error("No hay conexión con el servidor.");
        }

        const headers = this.getHeaders();
        if (isFormData) delete headers['Content-Type']; // Let browser set boundary

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            const res = await fetch(`${API_URL}${endpoint}`, {
                method: 'PUT',
                headers,
                body: isFormData ? body : JSON.stringify(body),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!res.ok) {
                const bodyText = await res.text();
                logApiError('PUT', endpoint, body, res, bodyText);
                if (handleSessionReplaced(res, bodyText)) {
                    throw new Error("Sesión reemplazada");
                }
                throw new Error(bodyText);
            }
            return res.json();
        } catch (networkErr) {
            const isNetworkFailure = networkErr.name === 'AbortError' ||
                networkErr.message?.includes('Failed to fetch') ||
                networkErr.message?.includes('NetworkError') ||
                networkErr.name === 'TypeError';

            if (isNetworkFailure && !isFormData && isOfflineQueueable(endpoint)) {
                console.warn(`⚠️ Fallo de conexión en PUT ${endpoint}. Guardando en cola offline...`);
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'PUT', body });
                return { offline: true, message: 'Fallo de red: Operación guardada localmente.' };
            }
            throw networkErr;
        }
    },

    async patch(endpoint, body, options = {}) {
        const timeoutMs = resolveTimeoutMs(endpoint, options);
        if (!navigator.onLine) {
            if (isOfflineQueueable(endpoint)) {
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'PATCH', body });
                return { offline: true, message: 'Operación guardada localmente.' };
            }
            throw new Error("No hay conexión con el servidor.");
        }

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

            const res = await fetch(`${API_URL}${endpoint}`, {
                method: 'PATCH',
                headers: this.getHeaders(),
                body: JSON.stringify(body),
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!res.ok) {
                const bodyText = await res.text();
                logApiError('PATCH', endpoint, body, res, bodyText);
                if (handleSessionReplaced(res, bodyText)) {
                    throw new Error("Sesión reemplazada");
                }
                throw new Error(bodyText);
            }
            return res.json();
        } catch (networkErr) {
            const isNetworkFailure = networkErr.name === 'AbortError' ||
                networkErr.message?.includes('Failed to fetch') ||
                networkErr.message?.includes('NetworkError') ||
                networkErr.name === 'TypeError';

            if (isNetworkFailure && isOfflineQueueable(endpoint)) {
                console.warn(`⚠️ Fallo de conexión en PATCH ${endpoint}. Guardando en cola offline...`);
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'PATCH', body });
                return { offline: true, message: 'Fallo de red: Operación guardada localmente.' };
            }
            throw networkErr;
        }
    },

    async delete(endpoint, body = undefined, options = {}) {
        const timeoutMs = resolveTimeoutMs(endpoint, options);
        if (!navigator.onLine) {
            if (isOfflineQueueable(endpoint)) {
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'DELETE', body });
                return { offline: true, message: 'Operación guardada localmente.' };
            }
            throw new Error("No hay conexión con el servidor.");
        }

        const fetchOptions = {
            method: 'DELETE',
            headers: this.getHeaders()
        };
        if (body !== undefined) {
            fetchOptions.body = JSON.stringify(body);
        }

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
            fetchOptions.signal = controller.signal;

            const res = await fetch(`${API_URL}${endpoint}`, fetchOptions);
            clearTimeout(timeoutId);

            if (!res.ok) {
                const bodyText = await res.text();
                logApiError('DELETE', endpoint, body, res, bodyText);
                if (handleSessionReplaced(res, bodyText)) {
                    throw new Error("Sesión reemplazada");
                }
                throw new Error(bodyText);
            }
            return res.json();
        } catch (networkErr) {
            const isNetworkFailure = networkErr.name === 'AbortError' ||
                networkErr.message?.includes('Failed to fetch') ||
                networkErr.message?.includes('NetworkError') ||
                networkErr.name === 'TypeError';

            if (isNetworkFailure && isOfflineQueueable(endpoint)) {
                console.warn(`⚠️ Fallo de conexión en DELETE ${endpoint}. Guardando en cola offline...`);
                await OfflineDB.enqueueRequest({ url: endpoint, method: 'DELETE', body });
                return { offline: true, message: 'Fallo de red: Operación guardada localmente.' };
            }
            throw networkErr;
        }
    },

    async syncOfflineRequests() {
        if (this._isSyncing) {
            console.log('🔄 Sincronización offline ya en curso. Omitiendo ejecución redundante.');
            return 0;
        }
        this._isSyncing = true;
        try {
            // Verificar si hay órdenes offline huérfanas en IndexedDB sin petición pendiente en cola
            try {
                const currentQueue = await OfflineDB.getQueue();
                const offlineOrders = await OfflineDB.getOfflineOrders();
                const queuedOfflineIds = new Set(currentQueue.filter(q => q._offlineId).map(q => q._offlineId));

                for (const offOrder of offlineOrders) {
                    if (offOrder.id && String(offOrder.id).startsWith('OFF-') && !queuedOfflineIds.has(offOrder.id)) {
                        console.log(`♻️ [Sync] Re-encolando orden offline huérfana detectada: ${offOrder.id}`);
                        let items = offOrder.items;
                        if (typeof items === 'string') {
                            try { items = JSON.parse(items); } catch (e) { }
                        }
                        if (Array.isArray(items)) {
                            items = items.map(it => {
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
                                return { ...it, id: cleanId, productId: cleanId };
                            });
                        }
                        const { id, _offline, _synced, _createdAt, timestamp, ...body } = offOrder;
                        body.items = items;
                        await OfflineDB.enqueueRequest({
                            url: '/orders',
                            method: 'POST',
                            body: body,
                            _offlineId: offOrder.id
                        });
                        queuedOfflineIds.add(offOrder.id);
                    }
                }
            } catch (errOrphan) {
                console.warn('⚠️ Error al escanear órdenes huérfanas:', errOrphan);
            }

            const queue = await OfflineDB.getQueue();
            if (queue.length === 0) return 0;

            let syncedCount = 0;
            for (const req of queue) {
                try {
                    const headers = this.getHeaders();
                    let fetchOptions;

                    // Special handling: if this is a POST or PUT /orders with a data URL proof,
                    // convert to FormData so the server processes the image as a real file via multer
                    const hasDataUrlProof = req.url.startsWith('/orders') && (req.method === 'POST' || req.method === 'PUT')
                        && req.body && typeof req.body.proof === 'string'
                        && req.body.proof.startsWith('data:');

                    if (hasDataUrlProof) {
                        const formData = new FormData();
                        // Convert data URL to Blob for file upload
                        const dataUrl = req.body.proof;
                        const [header, base64Data] = dataUrl.split(',');
                        const mimeMatch = header.match(/data:([^;]+)/);
                        const mime = mimeMatch ? mimeMatch[1] : 'image/webp';
                        const byteChars = atob(base64Data);
                        const byteArray = new Uint8Array(byteChars.length);
                        for (let i = 0; i < byteChars.length; i++) {
                            byteArray[i] = byteChars.charCodeAt(i);
                        }
                        const ext = mime.split('/')[1] || 'webp';
                        const blob = new Blob([byteArray], { type: mime });
                        formData.append('proof', blob, `offline_proof.${ext}`);

                        // Append all other fields (except proof which is now a file)
                        for (const [key, value] of Object.entries(req.body)) {
                            if (key === 'proof') continue;
                            if (value === null || value === undefined) continue;
                            if (typeof value === 'object') {
                                formData.append(key, JSON.stringify(value));
                            } else {
                                formData.append(key, value);
                            }
                        }

                        // For FormData, do NOT set Content-Type — browser will set multipart boundary
                        const formHeaders = { ...headers };
                        delete formHeaders['Content-Type'];
                        fetchOptions = {
                            method: req.method,
                            headers: formHeaders,
                            body: formData
                        };
                        console.log(`📸 Syncing offline order with proof as FormData file upload`);
                    } else {
                        fetchOptions = {
                            method: req.method,
                            headers
                        };
                        if (req.body) fetchOptions.body = JSON.stringify(req.body);
                    }

                    let finalRes = await fetch(`${API_URL}${req.url}`, fetchOptions);

                    // Si un POST /orders con comprobante falla con 400 (ej. imagen inválida), reintentar sin comprobante
                    if (!finalRes.ok && finalRes.status === 400 && hasDataUrlProof && req.url === '/orders' && req.method === 'POST') {
                        const firstErrBody = await finalRes.text().catch(() => '');
                        console.warn(`⚠️ [Sync] POST /orders rechazado (400) por imagen, reintentando sin proof:`, firstErrBody);
                        const { proof: _ignoredProof, ...bodyWithoutProof } = req.body;
                        finalRes = await fetch(`${API_URL}${req.url}`, {
                            method: 'POST',
                            headers: this.getHeaders(),
                            body: JSON.stringify(bodyWithoutProof)
                        });
                    }

                    const res = finalRes;
                    if (res.ok) {
                        await OfflineDB.removeFromQueue(req.id);
                        syncedCount++;

                        // If this was a POST to /orders, clean up the synced offline order
                        // AND rewrite any queued PUT/DELETE URLs that reference the old temp ID
                        if (req.url === '/orders' && req.method === 'POST') {
                            try {
                                const { getOfflineOrders, removeOfflineOrder } = await import('./order-service.js');
                                const offlineOrders = await getOfflineOrders();
                                // Prefer matching by _offlineId if available
                                let matched = null;
                                if (req._offlineId) {
                                    matched = offlineOrders.find(o => o.id === req._offlineId);
                                }
                                if (!matched) {
                                    const body = req.body || {};
                                    // Fallback: match by client name + total
                                    matched = offlineOrders.find(o =>
                                        o.client === body.client &&
                                        Math.abs(parseFloat(o.total) - parseFloat(body.total)) < 0.01
                                    );
                                }
                                if (matched) {
                                    await removeOfflineOrder(matched.id);
                                }

                                // ── URL REWRITING: update any queued PUT/DELETE that reference the old temp ID ──
                                const oldId = req._offlineId;
                                if (oldId) {
                                    // Get the real server ID from the response
                                    const responseData = await res.clone().json();
                                    const realId = responseData && responseData.id;
                                    if (realId && realId !== oldId) {
                                        // Get remaining queue (after removing this POST request)
                                        const remainingQueue = await OfflineDB.getQueue();
                                        for (const queued of remainingQueue) {
                                            if (queued.url && queued.url.includes(oldId)) {
                                                const oldUrl = queued.url;
                                                queued.url = queued.url.replace(oldId, realId);
                                                console.log(`🔄 Rewriting queued ${queued.method} URL: ${oldUrl} → ${queued.url}`);
                                                await OfflineDB.updateQueuedRequest(queued.id, { url: queued.url });
                                            }
                                        }

                                        // ── STATE UPDATE: replace temp ID with real ID in memory ──
                                        // This prevents the edit modal from re-entering offline path
                                        const updateStateArray = (arr) => {
                                            if (!arr) return;
                                            const idx = arr.findIndex(o => o.id == oldId);
                                            if (idx !== -1) {
                                                arr[idx].id = realId;
                                                delete arr[idx]._offline;
                                                console.log(`🔄 Updated state: replaced ${oldId} → ${realId}`);
                                            }
                                        };
                                        updateStateArray(state.orders);
                                        updateStateArray(state.waiterOrders);
                                        if (typeof window !== 'undefined') {
                                            window.dispatchEvent(new CustomEvent('orders-updated'));
                                            window.dispatchEvent(new CustomEvent('offline-sync-complete', { detail: { oldId, realId } }));
                                        }
                                    }
                                }
                            } catch (e) {
                                console.error("Error cleaning up offline orders after POST sync:", e);
                            }
                        } else if (req.method === 'PUT' && req.url && req.url.includes('/orders/')) {
                            // ── CLEANUP for synced PUT/DELETE on orders ──
                            // Remove stale entries from IndexedDB offline_orders store
                            // that were created by updateOfflineOrderLocally() during offline edits.
                            try {
                                const urlParts = req.url.split('/');
                                const orderIdx = urlParts.indexOf('orders');
                                const orderId = orderIdx !== -1 && urlParts[orderIdx + 1] ? urlParts[orderIdx + 1] : null;
                                if (orderId && !orderId.startsWith('OFF-')) {
                                    const { getOfflineOrders, removeOfflineOrder } = await import('./order-service.js');
                                    const offlineOrders = await getOfflineOrders();
                                    const staleOrder = offlineOrders.find(o => o.id === orderId);
                                    if (staleOrder) {
                                        await removeOfflineOrder(orderId);
                                        console.log(`🧹 Cleaned up stale offline order after ${req.method} sync: ${orderId}`);
                                    }
                                }
                            } catch (e) {
                                console.error("Error cleaning up offline orders after PUT sync:", e);
                            }
                        }
                    } else if (res.status === 401 || res.status === 400 || res.status === 404) {
                        // Si el error es un bad request o no autorizado, removerlo de la cola para no bloquear
                        const errorBody = await res.text().catch(() => '');
                        console.error("Failed offline request permanently:", req, "Status:", res.status, "Body:", errorBody);
                        await OfflineDB.removeFromQueue(req.id);
                        if ((res.status === 400 || res.status === 404) && req._offlineId) {
                            await OfflineDB.removeOfflineOrder(req._offlineId).catch(() => {});
                        }
                    }
                } catch (error) {
                    console.error("Retrying offline request failed. Still offline?", error);
                    break; // Stop syncing if we hit a network error again
                }
            }
            if (syncedCount > 0 && typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('orders-updated'));
            }
            return syncedCount;
        } finally {
            this._isSyncing = false;
        }
    }
};

/**
 * Helper robusto para descargar archivos exportados (CSV, backups, etc.)
 * Intenta primero autenticar mediante cabecera Bearer y generar Blob nativo.
 * Si falla, usa fallback mediante window.open con query parameter token.
 */
export async function downloadExportFile(endpoint, filename) {
    const token = ApiClient.getToken() || (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_token') : '');
    const separator = endpoint.includes('?') ? '&' : '?';
    const fallbackUrl = token ? `${endpoint}${separator}token=${encodeURIComponent(token)}` : endpoint;

    try {
        const res = await fetch(endpoint, {
            headers: token ? { 'Authorization': `Bearer ${token}` } : {}
        });
        if (!res.ok) {
            window.open(fallbackUrl, '_blank');
            return;
        }
        const blob = await res.blob();
        const blobUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename || 'export.csv';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1500);
    } catch (err) {
        console.warn('Fallback a window.open para descarga de archivo:', err);
        window.open(fallbackUrl, '_blank');
    }
}

ApiClient.downloadExport = downloadExportFile;
