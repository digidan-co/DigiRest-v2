<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { ApiClient } from '@/legacy/services/api-client.js';
import { state } from '@/legacy/core/state.js';
import { useUiStore } from '@/stores/ui.js';
import AiCrmInbox from '@/components/AiCrmInbox.vue';

const uiStore = useUiStore();
const templates = ref([]);

const userRole = computed(() => {
    if (state.user?.role) return String(state.user.role).toLowerCase();
    try {
        const u = JSON.parse(localStorage.getItem('pos_user') || '{}');
        return String(u.role || '').toLowerCase();
    } catch {
        return '';
    }
});

const isAdmin = computed(() => userRole.value === 'admin');
const isAllowedStaff = computed(() =>
    ['admin', 'cajero', 'supervisor'].includes(userRole.value) &&
    uiStore.hasFeature('aiCrm') &&
    uiStore.hasFeature('aiCrmInbox')
);

const restaurantName = computed(() => {
    return state.restaurantData?.name || state.config?.nombreRestaurante || 'DigiRest';
});

async function loadTemplatesIfPermitted() {
    if (!isAllowedStaff.value || !uiStore.hasFeature('aiCrmTemplates')) return;
    try {
        const res = await ApiClient.get('/ai-crm/templates');
        templates.value = Array.isArray(res?.data) ? res.data : [];
    } catch (_) {}
}

function goFullPanel() {
    if (typeof window.switchView === 'function') {
        localStorage.setItem('adminActiveTab', 'ai-crm');
        window.switchView('admin');
    }
}

function handleOpenTemplates() {
    localStorage.setItem('adminActiveTab', 'ai-crm');
    if (window.opener && !window.opener.closed) {
        window.opener.focus();
    } else {
        goFullPanel();
    }
}

watch(isAllowedStaff, (ok) => {
    if (ok) loadTemplatesIfPermitted();
}, { immediate: true });

onMounted(() => {
    if (isAllowedStaff.value) loadTemplatesIfPermitted();
});
</script>

<template>
    <div v-if="uiStore.activeView === 'crm-inbox'" class="space-y-3">
        <!-- Popout Slim Header -->
        <div class="bg-white px-4 py-2.5 rounded-2xl shadow-sm border border-gray-100 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
                <span class="w-9 h-9 rounded-xl bg-[var(--system-primary)] text-[var(--system-secondary)] flex items-center justify-center shadow-xs shrink-0">
                    <i class="fab fa-whatsapp text-base"></i>
                </span>
                <div class="min-w-0">
                    <div class="flex items-center gap-2">
                        <h1 class="text-sm sm:text-base font-extrabold text-gray-900 truncate">
                            {{ restaurantName }} · Bandeja WhatsApp
                        </h1>
                        <span class="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                            Ventana En Vivo
                        </span>
                    </div>
                    <p class="text-[11px] text-gray-500">
                        Chats sincronizados en tiempo real con el panel principal de DigiRest.
                    </p>
                </div>
            </div>

            <div class="flex items-center gap-2 shrink-0">
                <button
                    type="button"
                    @click="goFullPanel"
                    class="px-3 py-1.5 rounded-xl border border-gray-200 hover:bg-gray-50 text-gray-700 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                    <i class="fas fa-arrow-left text-[11px]"></i>
                    Abrir Sistema Completo aquí
                </button>
            </div>
        </div>

        <div v-if="!isAllowedStaff" class="bg-white p-8 rounded-2xl shadow-sm border border-gray-100 text-center space-y-3">
            <div class="w-12 h-12 mx-auto rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center text-xl">
                <i class="fas fa-lock"></i>
            </div>
            <h2 class="text-base font-bold text-gray-800">Acceso restringido a Bandeja CRM</h2>
            <p class="text-xs text-gray-500 max-w-md mx-auto">
                Inicia sesión como Administrador, Supervisor o Cajero en DigiRest y verifica que el módulo CRM esté habilitado para usar esta ventana.
            </p>
            <button
                type="button"
                @click="window.switchView && window.switchView('client')"
                class="btn-system-primary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer"
            >
                Ir al Menú / Inicio de Sesión
            </button>
        </div>

        <AiCrmInbox
            v-else
            :templates="templates"
            :is-admin="isAdmin"
            :popout="true"
            @open-templates="handleOpenTemplates"
        />
    </div>
</template>
