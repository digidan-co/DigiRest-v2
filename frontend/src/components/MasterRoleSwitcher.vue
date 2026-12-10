<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { state } from '@/legacy/core/state.js';
import { toast } from '@/legacy/components/ui.js';
import { useUiStore } from '@/stores/ui.js';

const uiStore = useUiStore();
const isOpen = ref(false);

const ROLE_OPTIONS = [
    {
        key: 'admin',
        label: 'Administrador (Original)',
        desc: 'Acceso total al panel, configuración, usuarios, finanzas y CRM IA.',
        icon: 'fas fa-user-shield',
        badgeClass: 'bg-amber-100 text-amber-700 border-amber-200',
        iconClass: 'bg-amber-50 text-amber-600',
    },
    {
        key: 'supervisor',
        label: 'Supervisor',
        desc: 'Supervisión operativa, pedidos, finanzas y Bandeja WhatsApp (sin Usuarios ni Configuración).',
        icon: 'fas fa-user-tie',
        badgeClass: 'bg-indigo-100 text-indigo-700 border-indigo-200',
        iconClass: 'bg-indigo-50 text-indigo-600',
    },
    {
        key: 'cajero',
        label: 'Cajero',
        desc: 'Pedidos, cobros, arqueo/cierre, reservas, clientes y Bandeja WhatsApp.',
        icon: 'fas fa-cash-register',
        badgeClass: 'bg-teal-100 text-teal-700 border-teal-200',
        iconClass: 'bg-teal-50 text-teal-600',
    },
    {
        key: 'mesero',
        label: 'Mesero',
        desc: 'Vista móvil de atención en mesas, toma y seguimiento de pedidos.',
        icon: 'fas fa-concierge-bell',
        badgeClass: 'bg-emerald-100 text-emerald-700 border-emerald-200',
        iconClass: 'bg-emerald-50 text-emerald-600',
    },
    {
        key: 'chef',
        label: 'Chef / Cocina',
        desc: 'Pantalla KDS de cocina para preparación y despacho de comandas.',
        icon: 'fas fa-fire',
        badgeClass: 'bg-orange-100 text-orange-700 border-orange-200',
        iconClass: 'bg-orange-50 text-orange-600',
    },
    {
        key: 'delivery',
        label: 'Repartidor',
        desc: 'Zona de domicilios, toma y entrega de pedidos.',
        icon: 'fas fa-motorcycle',
        badgeClass: 'bg-blue-100 text-blue-700 border-blue-200',
        iconClass: 'bg-blue-50 text-blue-600',
    },
    {
        key: 'client',
        label: 'Cliente (Menú Web)',
        desc: 'Vista pública del menú digital tal como la ve el cliente final.',
        icon: 'fas fa-store',
        badgeClass: 'bg-purple-100 text-purple-700 border-purple-200',
        iconClass: 'bg-purple-50 text-purple-600',
    },
];

const isMasterUser = computed(() => {
    const u = state.user;
    if (!u) return false;
    return Boolean(
        u.id === 'digidan_master_admin' ||
        u.id === 'master' ||
        u.name === 'digidanMasterAdmin' ||
        u.username === 'digidanMasterAdmin' ||
        u._isMasterAdmin
    );
});

const currentPreviewRole = computed(() => {
    if (!isMasterUser.value) return 'admin';
    if (state.user?._masterPreviewRole) return state.user._masterPreviewRole;
    if (uiStore.activeView === 'client') return 'client';
    if (uiStore.activeView === 'waiter') return 'mesero';
    if (uiStore.activeView === 'chef') return 'chef';
    if (uiStore.activeView === 'delivery') return 'delivery';
    return String(state.user?.role || 'admin').toLowerCase();
});

const isPreviewActive = computed(() => {
    return isMasterUser.value && Boolean(state.user?._masterPreviewRole);
});

const activeRoleMeta = computed(() => {
    return ROLE_OPTIONS.find((r) => r.key === currentPreviewRole.value) || ROLE_OPTIONS[0];
});

function openModal() {
    if (!isMasterUser.value) return;
    isOpen.value = true;
}

function closeModal() {
    isOpen.value = false;
}

function selectRole(roleKey) {
    if (!isMasterUser.value || !state.user) return;
    const option = ROLE_OPTIONS.find((r) => r.key === roleKey);
    if (!option) return;

    state.user._isMasterAdmin = true;
    if (roleKey === 'admin') {
        state.user._masterPreviewRole = null;
        state.user.role = 'admin';
        if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('digirest_master_preview_role');
        }
    } else {
        state.user._masterPreviewRole = roleKey;
        state.user.role = roleKey === 'client' ? 'admin' : roleKey;
        if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem('digirest_master_preview_role', roleKey);
        }
    }

    window.dispatchEvent(new CustomEvent('digirest:master-role-changed', { detail: { role: roleKey } }));

    if (typeof window.switchView === 'function') {
        if (roleKey === 'mesero') window.switchView('waiter');
        else if (roleKey === 'chef') window.switchView('chef');
        else if (roleKey === 'delivery') window.switchView('delivery');
        else if (roleKey === 'client') window.switchView('client');
        else window.switchView('admin');
    }

    closeModal();
    toast(
        roleKey === 'admin'
            ? 'Vista restaurada a Administrador (digidanMasterAdmin).'
            : `Explorando el sistema como: ${option.label}`,
        'success'
    );
}

function handleKeydown(e) {
    if (e.key === 'Escape' && isOpen.value) {
        closeModal();
    }
}

onMounted(() => {
    window.openMasterRoleModal = openModal;
    window.addEventListener('digirest:open-master-role-modal', openModal);
    window.addEventListener('keydown', handleKeydown);
});

onUnmounted(() => {
    if (window.openMasterRoleModal === openModal) {
        delete window.openMasterRoleModal;
    }
    window.removeEventListener('digirest:open-master-role-modal', openModal);
    window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
    <!-- Floating Preview Indicator across all views when digidanMasterAdmin is inspecting another role -->
    <div
        v-if="isPreviewActive && uiStore.activeView !== 'crm-inbox'"
        class="fixed bottom-4 left-4 z-[9998] flex flex-wrap items-center gap-2 bg-gray-900/95 text-white px-3.5 py-2 rounded-2xl shadow-2xl border border-white/15 backdrop-blur-md text-xs"
    >
        <span class="flex items-center gap-1.5 font-bold">
            <i :class="[activeRoleMeta.icon, 'text-amber-400']"></i>
            <span class="text-gray-300 font-medium">Vista Rol:</span>
            <span>{{ activeRoleMeta.label }}</span>
        </span>
        <div class="flex items-center gap-1.5 ml-1">
            <button
                type="button"
                @click="openModal"
                class="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold transition-colors cursor-pointer"
            >
                Cambiar Rol
            </button>
            <button
                type="button"
                @click="selectRole('admin')"
                class="px-2.5 py-1 rounded-xl bg-amber-500 hover:bg-amber-600 text-gray-900 font-extrabold transition-colors cursor-pointer"
            >
                Salir a MasterAdmin
            </button>
        </div>
    </div>

    <!-- Modal Selector de Rol (Solo digidanMasterAdmin) -->
    <div
        v-if="isOpen && isMasterUser"
        @click.self="closeModal"
        class="fixed inset-0 bg-black/60 z-[99999] flex justify-center items-center p-3 sm:p-4 backdrop-blur-sm"
    >
        <div class="bg-white rounded-3xl w-full max-w-2xl p-5 sm:p-6 shadow-2xl border border-gray-100 max-h-[90vh] flex flex-col">
            <div class="flex items-center justify-between border-b border-gray-100 pb-3.5 mb-4">
                <div class="flex items-center gap-3">
                    <div class="w-10 h-10 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-base shadow-xs">
                        <i class="fas fa-masks-theater"></i>
                    </div>
                    <div>
                        <h3 class="font-extrabold text-base text-gray-900 leading-tight">
                            Explorar Plataforma por Rol
                        </h3>
                        <p class="text-xs text-gray-500">
                            Cambia de vista sin cerrar tu sesión de <span class="font-mono font-bold text-gray-700">digidanMasterAdmin</span>
                        </p>
                    </div>
                </div>
                <button
                    type="button"
                    @click="closeModal"
                    class="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-500 flex items-center justify-center transition-colors cursor-pointer"
                    title="Cerrar"
                >
                    <i class="fas fa-times text-xs"></i>
                </button>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 overflow-y-auto pr-1">
                <button
                    v-for="role in ROLE_OPTIONS"
                    :key="role.key"
                    type="button"
                    @click="selectRole(role.key)"
                    :class="[
                        'text-left p-3.5 rounded-2xl border transition-all flex items-start gap-3 cursor-pointer',
                        currentPreviewRole === role.key
                            ? 'border-gray-900 bg-gray-50 ring-2 ring-gray-900/15'
                            : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50/70'
                    ]"
                >
                    <span :class="['w-10 h-10 rounded-xl flex items-center justify-center text-sm shrink-0', role.iconClass]">
                        <i :class="role.icon"></i>
                    </span>
                    <div class="min-w-0 flex-1">
                        <div class="flex items-center justify-between gap-2">
                            <span class="font-bold text-xs text-gray-900">{{ role.label }}</span>
                            <span
                                v-if="currentPreviewRole === role.key"
                                class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-gray-900 text-white shrink-0"
                            >
                                Actual
                            </span>
                        </div>
                        <p class="text-[11px] text-gray-500 mt-1 leading-snug">{{ role.desc }}</p>
                    </div>
                </button>
            </div>
        </div>
    </div>
</template>
