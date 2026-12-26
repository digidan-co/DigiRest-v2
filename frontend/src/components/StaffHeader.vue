<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { state } from '@/legacy/core/state.js';
import { useUiStore } from '@/stores/ui.js';
import { openWaiterHistory } from '@/legacy/views/waiter-view.js';
import { usePushBadge } from '@/composables/usePushBadge.js';
import PushAlertsBar from './PushAlertsBar.vue';

const ui = useUiStore();
const pushBadge = usePushBadge();
const showDeliveryPushModal = ref(false);

const staffRoles = ['mesero', 'waiter', 'chef', 'cocinero', 'delivery', 'repartidor'];
const staffViews = ['waiter', 'chef', 'delivery'];

const currentRole = computed(() => {
    if (state.user?.role) return state.user.role.toLowerCase();
    if (typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('pos_user');
            if (raw) return (JSON.parse(raw)?.role || '').toLowerCase();
        } catch (_) {}
    }
    return '';
});

const isVisible = computed(() => {
    return staffRoles.includes(currentRole.value) && staffViews.includes(ui.activeView);
});

const restaurantName = computed(() => {
    return state.restaurantData?.name || state.config?.nombreRestaurante || 'DigiRest';
});

const restaurantLogo = computed(() => {
    return state.config?.logo || state.restaurantData?.logo || '';
});

const userName = computed(() => {
    if (state.user?.name) return state.user.name;
    if (typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('pos_user');
            if (raw) {
                const parsedName = JSON.parse(raw)?.name;
                if (parsedName) return parsedName;
            }
        } catch (_) {}
    }
    if (ui.activeView === 'chef') return 'Chef';
    if (ui.activeView === 'delivery') return 'Repartidor';
    return 'Mesero';
});

const panelMeta = computed(() => {
    if (ui.activeView === 'chef') {
        return {
            title: 'Cocina en Vivo',
            icon: 'fas fa-fire',
            badgeCls: 'bg-orange-50 text-orange-700 border-orange-200',
            greetingCls: 'text-green-600',
            dotCls: 'bg-green-500',
        };
    }
    if (ui.activeView === 'delivery') {
        return {
            title: 'Zona de Reparto',
            icon: 'fas fa-motorcycle',
            badgeCls: 'bg-blue-50 text-blue-700 border-blue-200',
            greetingCls: 'text-blue-600',
            dotCls: 'bg-blue-500',
        };
    }
    return {
        title: 'Panel del Mesero',
        icon: 'fas fa-concierge-bell',
        badgeCls: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        greetingCls: 'text-emerald-600',
        dotCls: 'bg-emerald-500',
    };
});

const capsuleMaxWidth = computed(() => {
    return ui.activeView === 'chef' ? 'max-w-[1600px]' : 'max-w-5xl';
});

function handleOpenHistory() {
    openWaiterHistory();
}

function handleOpenArchived() {
    if (typeof window.openArchived === 'function') {
        window.openArchived();
    }
}

function handleLogout() {
    if (window.handleLogoutUser) {
        window.handleLogoutUser();
    }
}

function onKeydown(e) {
    if (e.key === 'Escape' && showDeliveryPushModal.value) {
        showDeliveryPushModal.value = false;
    }
}

onMounted(() => {
    window.addEventListener('keydown', onKeydown);
    if (ui.activeView === 'delivery' || currentRole.value === 'delivery' || currentRole.value === 'repartidor') {
        if (state.user) pushBadge.refreshStatus();
    }
});

onUnmounted(() => {
    window.removeEventListener('keydown', onKeydown);
});

watch(
    () => [state.user?.id, ui.activeView],
    () => {
        if (ui.activeView === 'delivery') {
            if (state.user) pushBadge.refreshStatus();
        } else {
            showDeliveryPushModal.value = false;
        }
    }
);
</script>

<template>
    <!-- Fila superior: Logo y nombre del restaurante centrados arriba de la cápsula -->
    <div v-if="isVisible"
        class="w-full px-4 pb-1 flex items-center justify-center gap-2"
        style="padding-top: calc(0.65rem + env(safe-area-inset-top, 0px));">
        <div class="w-7 h-7 rounded-full bg-[var(--system-primary)] text-[var(--system-secondary)] flex items-center justify-center font-black shadow-xs shrink-0 overflow-hidden">
            <img v-if="restaurantLogo" :src="restaurantLogo" alt="Logo" class="w-full h-full object-cover" />
            <i v-else class="fas fa-utensils text-xs"></i>
        </div>
        <h1 class="text-sm sm:text-base font-extrabold text-gray-900 leading-tight truncate tracking-tight">
            {{ restaurantName }}
        </h1>
    </div>

    <!-- Cápsula flotante sticky con título del panel, saludo y acciones -->
    <div v-if="isVisible"
        class="sticky top-0 z-40 w-full pointer-events-none px-3 sm:px-5 pt-1.5 pb-2"
        style="padding-top: max(0.375rem, env(safe-area-inset-top, 0px));">
        <header
            class="pointer-events-auto mx-auto min-h-[3.5rem] py-1.5 px-3 sm:px-4 rounded-full bg-white/95 backdrop-blur-md border border-gray-200/90 shadow-lg shadow-slate-900/10 flex items-center justify-between gap-2 transition-all"
            :class="capsuleMaxWidth">
            <!-- Left: Role Icon + Panel Title + Greeting -->
            <div class="flex items-center gap-2.5 min-w-0">
                <span
                    class="w-9 h-9 rounded-full flex items-center justify-center shrink-0 border"
                    :class="panelMeta.badgeCls">
                    <i :class="panelMeta.icon" class="text-xs"></i>
                </span>
                <div class="min-w-0 flex flex-col justify-center">
                    <h2 class="text-[13px] sm:text-sm font-extrabold text-gray-900 leading-tight truncate">
                        {{ panelMeta.title }}
                    </h2>
                    <p
                        class="flex items-center gap-1.5 mt-0.5 text-[11px] font-bold leading-tight truncate"
                        :class="panelMeta.greetingCls">
                        <span class="w-1.5 h-1.5 rounded-full animate-pulse shrink-0" :class="panelMeta.dotCls"></span>
                        <span class="truncate">Hola, {{ userName }}</span>
                    </p>
                </div>
            </div>

            <!-- Right: Role-specific Actions + Logout -->
            <div class="flex items-center gap-1.5 shrink-0">
                <!-- Waiter: Historial Hoy -->
                <button
                    v-if="ui.activeView === 'waiter'"
                    type="button"
                    @click="handleOpenHistory"
                    class="w-9 h-9 sm:w-auto sm:px-3 rounded-full bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200/80 text-xs font-bold flex items-center justify-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                    title="Historial Hoy"
                    aria-label="Historial Hoy">
                    <i class="fas fa-history text-xs text-blue-500"></i>
                    <span class="hidden sm:inline">Historial Hoy</span>
                </button>

                <!-- Chef: Archivados -->
                <button
                    v-else-if="ui.activeView === 'chef'"
                    type="button"
                    @click="handleOpenArchived"
                    class="w-9 h-9 sm:w-auto sm:px-3 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-200/80 text-xs font-bold flex items-center justify-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                    title="Archivados"
                    aria-label="Archivados">
                    <i class="fas fa-archive text-xs"></i>
                    <span class="hidden sm:inline">Archivados</span>
                </button>

                <!-- Delivery: Bell Notifications + Archivados -->
                <template v-else-if="ui.activeView === 'delivery'">
                    <button
                        type="button"
                        @click="showDeliveryPushModal = true"
                        class="relative w-9 h-9 rounded-full flex items-center justify-center transition-all active:scale-95 cursor-pointer border"
                        :class="
                            pushBadge.isSubscribed.value
                                ? 'bg-blue-50 hover:bg-blue-100 text-blue-600 border-blue-200'
                                : 'bg-gray-100 hover:bg-gray-200 text-gray-600 border-gray-200/80'
                        "
                        title="Notificaciones en el teléfono"
                        aria-label="Notificaciones en el teléfono">
                        <i :class="pushBadge.isSubscribed.value ? 'fas fa-bell' : 'fas fa-bell-slash'" class="text-xs"></i>
                        <span
                            v-if="pushBadge.isSubscribed.value"
                            class="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-white"></span>
                    </button>
                    <button
                        type="button"
                        @click="handleOpenArchived"
                        class="w-9 h-9 sm:w-auto sm:px-3 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-700 border border-gray-200/80 text-xs font-bold flex items-center justify-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                        title="Pedidos archivados"
                        aria-label="Pedidos archivados">
                        <i class="fas fa-archive text-xs"></i>
                        <span class="hidden md:inline">Archivados</span>
                    </button>
                </template>

                <!-- Logout -->
                <button
                    type="button"
                    @click="handleLogout"
                    class="w-9 h-9 sm:w-auto sm:px-3.5 rounded-full text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 hover:text-red-700 border border-red-200/80 flex items-center justify-center gap-1.5 transition-all active:scale-95 shadow-2xs cursor-pointer"
                    title="Cerrar Sesión"
                    aria-label="Cerrar Sesión">
                    <i class="fas fa-sign-out-alt text-xs"></i>
                    <span class="hidden sm:inline">Salir</span>
                </button>
            </div>
        </header>
    </div>

    <!-- Modal flotante de notificaciones para repartidor -->
    <div
        v-if="isVisible && ui.activeView === 'delivery' && showDeliveryPushModal"
        @click.self="showDeliveryPushModal = false"
        class="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 pointer-events-auto">
        <div class="bg-white rounded-3xl shadow-2xl w-full max-w-md p-5 border border-gray-100">
            <div class="flex items-center justify-between pb-3 mb-4 border-b border-gray-100">
                <div class="flex items-center gap-2.5">
                    <span class="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                        <i class="fas fa-bell text-sm"></i>
                    </span>
                    <h3 class="font-extrabold text-sm text-gray-900">Notificaciones de Domicilios</h3>
                </div>
                <button
                    type="button"
                    @click="showDeliveryPushModal = false"
                    class="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-500 flex items-center justify-center transition-colors cursor-pointer"
                    aria-label="Cerrar">
                    <i class="fas fa-times text-xs"></i>
                </button>
            </div>
            <PushAlertsBar mode="delivery" :embedded="true" />
        </div>
    </div>
</template>
