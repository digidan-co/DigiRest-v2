import { ref, computed } from 'vue';
import { ApiClient } from '@/legacy/services/api-client.js';

const isSubscribed = ref(false);
const subscribedCount = ref(0);
const loading = ref(false);
const permission = ref(
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'default'
);

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

export function usePushBadge() {
    const isSupported = computed(
        () =>
            typeof window !== 'undefined' &&
            'serviceWorker' in navigator &&
            'PushManager' in window &&
            'Notification' in window
    );

    const isIos = computed(() => {
        if (typeof navigator === 'undefined') return false;
        return (
            /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
        );
    });

    const isStandalone = computed(() => {
        if (typeof window === 'undefined') return false;
        return (
            window.matchMedia('(display-mode: standalone)').matches ||
            Boolean(window.navigator.standalone)
        );
    });

    const needsHomeScreenInstall = computed(() => isIos.value && !isStandalone.value);

    async function refreshStatus() {
        if (typeof window !== 'undefined' && 'Notification' in window) {
            permission.value = Notification.permission;
        }
        if (!isSupported.value) {
            isSubscribed.value = false;
            subscribedCount.value = 0;
            return;
        }
        try {
            const reg = await navigator.serviceWorker.ready;
            const sub = await reg.pushManager.getSubscription();
            const endpoint = sub?.endpoint || '';
            const q = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
            const res = await ApiClient.get(`/push/status${q}`);
            subscribedCount.value = Number(res?.data?.subscribedCount || 0);
            isSubscribed.value = Boolean(sub && res?.data?.hasEndpoint);
        } catch {
            isSubscribed.value = false;
        }
    }

    async function subscribePush() {
        if (!isSupported.value) {
            return { ok: false, error: 'Tu navegador no soporta notificaciones push en esta vista.' };
        }
        loading.value = true;
        try {
            const perm = await Notification.requestPermission();
            permission.value = perm;
            if (perm !== 'granted') {
                return {
                    ok: false,
                    error:
                        perm === 'denied'
                            ? 'Bloqueaste las notificaciones. Actívalas en los ajustes del navegador/teléfono.'
                            : 'No se concedió permiso para notificaciones.',
                };
            }

            const keyRes = await ApiClient.get('/push/vapid-public-key');
            const publicKey = String(keyRes?.publicKey || '').trim();
            if (!publicKey) return { ok: false, error: 'El servidor no devolvió clave VAPID válida.' };

            const reg = await navigator.serviceWorker.ready;
            let sub = await reg.pushManager.getSubscription();
            if (!sub) {
                sub = await reg.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: urlBase64ToUint8Array(publicKey),
                });
            }

            const json = sub.toJSON();
            await ApiClient.post('/push/subscribe', { endpoint: json.endpoint, keys: json.keys });
            await refreshStatus();
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e?.message || 'No se pudo activar las alertas en este dispositivo.' };
        } finally {
            loading.value = false;
        }
    }

    async function unsubscribePush() {
        if (!isSupported.value) return { ok: true };
        loading.value = true;
        try {
            const reg = await navigator.serviceWorker.ready;
            const sub = await reg.pushManager.getSubscription();
            if (sub) {
                const endpoint = sub.endpoint;
                await ApiClient.post('/push/unsubscribe', { endpoint }).catch(() => {});
                await sub.unsubscribe().catch(() => {});
            }
            await refreshStatus();
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e?.message || 'No se pudo desactivar las alertas.' };
        } finally {
            loading.value = false;
        }
    }

    async function sendTestPush() {
        loading.value = true;
        try {
            const res = await ApiClient.post('/push/test', {});
            if (Number(res?.data?.sent || 0) === 0) {
                return { ok: false, error: 'No se pudo entregar la prueba (suscripción expirada o rechazada).' };
            }
            return { ok: true };
        } catch (e) {
            return { ok: false, error: e?.message || 'Error enviando notificación de prueba.' };
        } finally {
            loading.value = false;
        }
    }

    async function clearAppBadgeAndNotifications() {
        if (typeof window === 'undefined') return;
        try {
            if (typeof navigator.clearAppBadge === 'function') await navigator.clearAppBadge();
        } catch {}
        try {
            if ('serviceWorker' in navigator) {
                const reg = await navigator.serviceWorker.ready;
                const target = reg.active || navigator.serviceWorker.controller;
                if (target) target.postMessage({ type: 'DIGIREST_CLEAR_BADGE' });
                const sub = await reg.pushManager?.getSubscription();
                await ApiClient.post('/push/clear-badge', { endpoint: sub?.endpoint || null }).catch(() => {});
            }
        } catch {}
    }

    return {
        isSupported,
        isIos,
        isStandalone,
        needsHomeScreenInstall,
        permission,
        isSubscribed,
        subscribedCount,
        loading,
        refreshStatus,
        subscribePush,
        unsubscribePush,
        sendTestPush,
        clearAppBadgeAndNotifications,
    };
}
