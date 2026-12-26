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
        validator: (v) => ['orders', 'delivery', 'whatsapp'].includes(v),
    },
});

const pushBadge = usePushBadge();
const uiStore = useUiStore();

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
    if (state.user) pushBadge.refreshStatus();
});

watch(
    () => [state.user?.id, state.user?.role, uiStore.activeView],
    () => {
        if (state.user) pushBadge.refreshStatus();
    }
);
</script>

<template>
    <div
        class="bg-white px-4 py-3 rounded-2xl border shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
        :class="copy.borderCls"
    >
        <div class="flex items-start gap-2.5 min-w-0">
            <span
                class="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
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
                <p class="text-[11px] text-gray-500 mt-0.5">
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
            class="flex flex-wrap items-center gap-1.5 shrink-0"
        >
            <button
                v-if="!pushBadge.isSubscribed.value"
                type="button"
                :disabled="pushBadge.loading.value"
                @click="handleEnablePush"
                class="px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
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
                    class="px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
                    :class="copy.btnCls"
                >
                    <i :class="`fas ${copy.testIcon} text-[10px]`"></i>
                    <span>Probar</span>
                </button>
                <button
                    type="button"
                    :disabled="pushBadge.loading.value"
                    @click="handleDisablePush"
                    class="px-3 py-1.5 rounded-xl border border-gray-200 text-gray-600 hover:bg-gray-50 text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                    Desactivar
                </button>
            </template>
        </div>
    </div>
</template>
