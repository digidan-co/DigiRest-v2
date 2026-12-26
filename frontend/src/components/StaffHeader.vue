<script setup>
import { computed } from 'vue';
import { state } from '@/legacy/core/state.js';
import { useUiStore } from '@/stores/ui.js';

const ui = useUiStore();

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

const roleBadge = computed(() => {
    const role = currentRole.value;
    let name = state.user?.name;
    if (!name && typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('pos_user');
            if (raw) name = JSON.parse(raw)?.name;
        } catch (_) {}
    }
    name = name || 'Staff';

    if (role === 'chef' || role === 'cocinero') {
        return {
            label: `Chef: ${name}`,
            icon: 'fas fa-fire',
            cls: 'bg-orange-50 text-orange-700 border-orange-200'
        };
    }
    if (role === 'delivery' || role === 'repartidor') {
        return {
            label: `Repartidor: ${name}`,
            icon: 'fas fa-motorcycle',
            cls: 'bg-blue-50 text-blue-700 border-blue-200'
        };
    }
    return null;
});

function handleLogout() {
    if (window.handleLogoutUser) {
        window.handleLogoutUser();
    }
}
</script>

<template>
    <div v-if="isVisible"
        class="sticky top-0 z-40 w-full pointer-events-none px-3 sm:px-5 pb-2"
        style="padding-top: calc(0.6rem + env(safe-area-inset-top, 0px));">
        <header
            class="pointer-events-auto max-w-5xl mx-auto h-14 px-2.5 sm:px-3.5 rounded-full bg-white/95 backdrop-blur-md border border-gray-200/90 shadow-lg shadow-slate-900/10 flex items-center justify-between gap-2 transition-all">
            <!-- Left: Brand / Restaurant Info -->
            <div class="flex items-center gap-2.5 sm:gap-3 min-w-0">
                <div class="w-9 h-9 rounded-full bg-[var(--system-primary)] text-[var(--system-secondary)] flex items-center justify-center font-black shadow-xs shrink-0 overflow-hidden">
                    <img v-if="restaurantLogo" :src="restaurantLogo" alt="Logo" class="w-full h-full object-cover" />
                    <i v-else class="fas fa-utensils text-sm"></i>
                </div>
                <div class="min-w-0 flex flex-col justify-center">
                    <h1 class="text-sm sm:text-[15px] font-extrabold text-gray-900 leading-tight truncate tracking-tight">
                        {{ restaurantName }}
                    </h1>
                    <div v-if="roleBadge" class="flex items-center gap-1.5 mt-0.5">
                        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9.5px] sm:text-[10.5px] font-bold border leading-none" :class="roleBadge.cls">
                            <i :class="roleBadge.icon" class="text-[8.5px]"></i>
                            <span class="truncate max-w-[140px] sm:max-w-none">{{ roleBadge.label }}</span>
                        </span>
                    </div>
                </div>
            </div>

            <!-- Right: Actions -->
            <div class="flex items-center gap-2 shrink-0">
                <button type="button" @click="handleLogout"
                    class="flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-bold text-red-600 bg-red-50 hover:bg-red-100 hover:text-red-700 border border-red-200/80 transition-all active:scale-95 shadow-2xs cursor-pointer"
                    title="Cerrar Sesión">
                    <i class="fas fa-sign-out-alt text-xs"></i>
                    <span class="hidden sm:inline">Cerrar Sesión</span>
                    <span class="sm:hidden">Salir</span>
                </button>
            </div>
        </header>
    </div>
</template>
