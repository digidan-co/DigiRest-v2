<script setup>
import { computed, onMounted, watch } from 'vue';
import { state } from '@/legacy/core/state.js';
import { useUiStore } from '@/stores/ui.js';
import { toast } from '@/legacy/components/ui.js';
import { usePushBadge } from '@/composables/usePushBadge.js';

const props = defineProps({
    mode: {
        type: String,
        default: 'orders',
        validator: (v) => ['orders', 'delivery', 'whatsapp', 'config'].includes(v),
    },
    embedded: {
        type: Boolean,
        default: false,
    },
});

const pushBadge = usePushBadge();
const uiStore = useUiStore();

const userRole = computed(() => {
    if (state.user?.role) return String(state.user.role).toLowerCase();
    try {
        const raw = localStorage.getItem('pos_user');
        return raw ? String(JSON.parse(raw)?.role || '').toLowerCase() : '';
    } catch {
        return '';
    }
});

const isConfigMode = computed(() => props.mode === 'config');
const isAllowedConfigRole = computed(() => ['admin', 'supervisor', 'cajero'].includes(userRole.value));

function syncConfigAdminOnlyVisibility() {
    if (!isConfigMode.value || typeof document === 'undefined') return;
    const isAdmin = userRole.value === 'admin';
    document.querySelectorAll('#panel-config [data-config-admin-only]').forEach((el) => {
        el.classList.toggle('hidden', !isAdmin);
    });
    const subtitleEl = document.querySelector('#panel-config > div > div:first-child p');
    if (subtitleEl) {
        if (!subtitleEl.dataset.adminSubtitle) {
            subtitleEl.dataset.adminSubtitle = subtitleEl.textContent || '';
        }
        subtitleEl.textContent = isAdmin
            ? subtitleEl.dataset.adminSubtitle
            : 'Controla la apertura del restaurante y tus notificaciones en el teléfono';
    }
}

const copy = computed(() => {
    if (props.mode === 'delivery') {
        return {
            title: 'Alertas de domicilios listos',
            description:
                'Activa o desactiva las notificaciones en tu teléfono de forma independiente. Te avisaremos cuando un pedido a domicilio pase a estado Terminado.',
            enableLabel: 'Activar alertas',
            enabledToast: 'Alertas de domicilios activadas en este dispositivo.',
            disabledToast: 'Alertas de domicilios desactivadas en este dispositivo.',
            testToast: 'Prueba enviada. Minimiza o sal de la app para ver la alerta.',
            iconActiveCls: 'bg-blue-50 text-blue-600',
            badgeActiveCls: 'bg-blue-50 text-blue-700',
            btnCls: 'bg-blue-600 hover:bg-blue-700 text-white',
            borderCls: 'border-blue-100',
            testIcon: 'fa-motorcycle',
        };
    }
    if (props.mode === 'config') {
        return {
            title: 'Alertas en el dispositivo',
            description: 'Pedidos locales, generales y WhatsApp',
            enableLabel: 'Activar',
            enabledToast: 'Alertas activadas en este dispositivo.',
            disabledToast: 'Alertas desactivadas en este dispositivo.',
            testToast: 'Prueba enviada. Minimiza o sal de la app para ver la alerta.',
            iconActiveCls: 'bg-emerald-50 text-emerald-600',
            badgeActiveCls: 'bg-emerald-50 text-emerald-700',
            btnCls: 'btn-system-primary',
            borderCls: 'border-gray-200/80',
            testIcon: 'fa-paper-plane',
        };
    }
    if (props.mode === 'whatsapp') {
        return {
            title: 'Alertas y badge en el teléfono',
            description:
                'Muestra notificación y el badge nativo al recibir mensajes de WhatsApp o pedidos entrantes, y se limpia al abrir la app.',
            enableLabel: 'Activar alertas y badge',
            enabledToast: 'Alertas y badge activados en este dispositivo.',
            disabledToast: 'Alertas desactivadas en este dispositivo.',
            testToast: 'Prueba enviada. Minimiza o sal de la app para ver el badge.',
            iconActiveCls: 'bg-emerald-50 text-emerald-600',
            badgeActiveCls: 'bg-emerald-50 text-emerald-700',
            btnCls: 'btn-system-primary',
            borderCls: 'border-gray-100',
            testIcon: 'fa-paper-plane',
        };
    }
    return {
        title: 'Alertas de pedidos en el teléfono',
        description:
            'Recibe notificaciones nativas y badge al ingresar pedidos nuevos (locales o generales).',
        enableLabel: 'Activar alertas',
        enabledToast: 'Alertas de pedidos activadas en este dispositivo.',
        disabledToast: 'Alertas de pedidos desactivadas en este dispositivo.',
        testToast: 'Prueba enviada. Minimiza o sal de la app para ver la alerta.',
        iconActiveCls: 'bg-emerald-50 text-emerald-600',
        badgeActiveCls: 'bg-emerald-50 text-emerald-700',
        btnCls: 'btn-system-primary',
        borderCls: 'border-gray-100',
        testIcon: 'fa-paper-plane',
    };
});

async function handleEnablePush() {
    const res = await pushBadge.subscribePush();
    if (res.ok) toast(copy.value.enabledToast, 'success');
    else toast(res.error || 'No se pudieron activar las alertas.', 'error');
}

async function handleDisablePush() {
    const res = await pushBadge.unsubscribePush();
    if (res.ok) toast(copy.value.disabledToast, 'success');
    else toast(res.error || 'No se pudieron desactivar las alertas.', 'error');
}

async function handleTestPush() {
    const res = await pushBadge.sendTestPush();
    if (res.ok) toast(copy.value.testToast, 'success');
    else toast(res.error || 'No se pudo enviar la prueba.', 'error');
}

onMounted(() => {
    syncConfigAdminOnlyVisibility();
    if (state.user) pushBadge.refreshStatus();
});

watch(
    () => [state.user?.id, state.user?.role, uiStore.activeView],
    () => {
        syncConfigAdminOnlyVisibility();
        if (state.user) pushBadge.refreshStatus();
    }
);
</script>

<template>
    <!-- Modo compacto en Configuración (al lado de "Estado del Restaurante") -->
    <div
        v-if="isConfigMode && isAllowedConfigRole"
        class="w-full h-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gray-50 border border-gray-200/80 px-4 py-3 sm:py-2.5 rounded-xl shadow-xs"
    >
        <div class="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
            <span
                class="w-8 h-8 sm:w-7 sm:h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 sm:mt-0"
                :class="pushBadge.isSubscribed.value ? copy.iconActiveCls : 'bg-gray-200/70 text-gray-500'"
            >
                <i :class="pushBadge.isSubscribed.value ? 'fas fa-bell' : 'fas fa-bell-slash'" class="text-xs sm:text-[11px]"></i>
            </span>
            <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                    <h4 class="font-bold text-gray-800 text-xs leading-tight">{{ copy.title }}</h4>
                    <span
                        class="text-[9px] font-bold px-1.5 py-0.5 rounded-full shrink-0"
                        :class="pushBadge.isSubscribed.value ? copy.badgeActiveCls : 'bg-gray-200/80 text-gray-600'"
                    >
                        {{ pushBadge.isSubscribed.value ? 'Activo' : 'Inactivo' }}
                    </span>
                </div>
                <p class="text-[11px] sm:text-[10px] text-gray-400 leading-snug mt-0.5">
                    <span v-if="pushBadge.needsHomeScreenInstall.value" class="text-amber-700 font-medium">
                        iPhone: instala desde <strong>Compartir → Pantalla de inicio</strong>
                    </span>
                    <span v-else-if="!pushBadge.isSupported.value">
                        No soportado en este navegador
                    </span>
                    <span v-else>
                        {{ copy.description }}
                    </span>
                </p>
            </div>
        </div>
        <div
            v-if="pushBadge.isSupported.value && !pushBadge.needsHomeScreenInstall.value"
            class="flex items-center gap-2 sm:gap-1.5 shrink-0 w-full sm:w-auto sm:ml-auto"
        >
            <button
                v-if="!pushBadge.isSubscribed.value"
                type="button"
                :disabled="pushBadge.loading.value"
                @click="handleEnablePush"
                class="w-full sm:w-auto justify-center px-3 py-2 sm:py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                :class="copy.btnCls"
            >
                <i class="fas fa-bell text-[10px]"></i>
                <span>{{ pushBadge.loading.value ? 'Activando...' : copy.enableLabel }}</span>
            </button>
            <template v-else>
                <button
                    type="button"
                    :disabled="pushBadge.loading.value"
                    @click="handleTestPush"
                    class="flex-1 sm:flex-none justify-center px-3 sm:px-2.5 py-2 sm:py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1.5 sm:gap-1 cursor-pointer disabled:opacity-50 transition-colors whitespace-nowrap"
                    :class="copy.btnCls"
                    title="Enviar notificación de prueba"
                >
                    <i :class="`fas ${copy.testIcon} text-[10px]`"></i>
                    <span>Probar</span>
                </button>
                <button
                    type="button"
                    :disabled="pushBadge.loading.value"
                    @click="handleDisablePush"
                    class="flex-1 sm:flex-none justify-center px-3 sm:px-2.5 py-2 sm:py-1.5 rounded-lg border border-gray-200 bg-white text-gray-600 hover:bg-gray-100 text-[11px] font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                    Desactivar
                </button>
            </template>
        </div>
    </div>

    <!-- Modo estándar / embebido en modal (DeliveryView, etc.) -->
    <div
        v-else-if="!isConfigMode"
        :class="
            embedded
                ? 'flex flex-col gap-3'
                : ['bg-white px-4 py-3 rounded-2xl border shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2.5', copy.borderCls]
        "
    >
        <div class="flex items-start gap-2.5 min-w-0">
            <span
                class="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                :class="pushBadge.isSubscribed.value ? copy.iconActiveCls : 'bg-gray-100 text-gray-500'"
            >
                <i :class="pushBadge.isSubscribed.value ? 'fas fa-bell' : 'fas fa-bell-slash'" class="text-xs"></i>
            </span>
            <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                    <h3 class="text-xs font-bold text-gray-900">{{ copy.title }}</h3>
                    <span
                        class="text-[10px] font-bold px-1.5 py-0.5 rounded-full"
                        :class="pushBadge.isSubscribed.value ? copy.badgeActiveCls : 'bg-gray-100 text-gray-500'"
                    >
                        {{ pushBadge.isSubscribed.value ? 'Activo' : 'Inactivo' }}
                    </span>
                </div>
                <p class="text-[11px] text-gray-500 mt-0.5 leading-relaxed">
                    <span v-if="pushBadge.needsHomeScreenInstall.value" class="text-amber-700 font-medium">
                        En iPhone instala la app primero: <strong>Compartir → Agregar a pantalla de inicio</strong> y ábrela desde ese ícono.
                    </span>
                    <span v-else-if="!pushBadge.isSupported.value">
                        Este navegador no soporta notificaciones push en esta vista (requiere HTTPS o app instalada).
                    </span>
                    <span v-else>
                        {{ copy.description }}
                    </span>
                </p>
            </div>
        </div>
        <div
            v-if="pushBadge.isSupported.value && !pushBadge.needsHomeScreenInstall.value"
            class="flex flex-wrap items-center gap-2 shrink-0"
            :class="embedded ? 'pt-1' : ''"
        >
            <button
                v-if="!pushBadge.isSubscribed.value"
                type="button"
                :disabled="pushBadge.loading.value"
                @click="handleEnablePush"
                class="px-3.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                :class="[copy.btnCls, embedded ? 'w-full' : '']"
            >
                <i class="fas fa-bell text-[10px]"></i>
                <span>{{ pushBadge.loading.value ? 'Activando...' : copy.enableLabel }}</span>
            </button>
            <template v-else>
                <button
                    type="button"
                    :disabled="pushBadge.loading.value"
                    @click="handleTestPush"
                    class="px-3.5 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                    :class="[copy.btnCls, embedded ? 'flex-1' : '']"
                >
                    <i :class="`fas ${copy.testIcon} text-[10px]`"></i>
                    <span>Probar</span>
                </button>
                <button
                    type="button"
                    :disabled="pushBadge.loading.value"
                    @click="handleDisablePush"
                    class="px-3.5 py-2 rounded-xl border border-gray-200 text-gray-600 hover:bg-gray-50 text-xs font-bold cursor-pointer disabled:opacity-50"
                    :class="embedded ? 'flex-1' : ''"
                >
                    Desactivar
                </button>
            </template>
        </div>
    </div>
</template>
