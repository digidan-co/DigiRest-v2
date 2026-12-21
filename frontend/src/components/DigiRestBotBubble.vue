<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { getSocket } from '@/legacy/services/order-service.js';
import { state } from '@/legacy/core/state.js';
import { useUiStore } from '@/stores/ui.js';

const uiStore = useUiStore();

const bubbles = ref([]);
const selectedReminder = ref(null);
const hoveredIds = ref(new Set());

let boundSocket = null;
let socketAttachTimer = null;
let tickTimer = null;
const TICK_MS = 200;

const isStaffSession = computed(() => {
    if (uiStore.activeView === 'client' || uiStore.activeView === 'tracker' || uiStore.activeView === 'display') {
        return false;
    }
    if (state.user?._masterPreviewRole === 'client') return false;
    return Boolean(state.user && state.user.role);
});

const isAdminOrCaja = computed(() => {
    const r = String(state.user?.role || '').toLowerCase();
    return ['admin', 'cajero', 'supervisor'].includes(r);
});

function playBotChime() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const now = ctx.currentTime;

        const playNote = (freq, startOffset, duration) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + startOffset);
            gain.gain.setValueAtTime(0.0001, now + startOffset);
            gain.gain.exponentialRampToValueAtTime(0.08, now + startOffset + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + startOffset);
            osc.stop(now + startOffset + duration + 0.02);
        };

        playNote(784, 0, 0.14);   // G5
        playNote(1046.5, 0.11, 0.22); // C6
        setTimeout(() => {
            try { ctx.close(); } catch (_) {}
        }, 600);
    } catch (_) {}
}

function addReminderBubble(payload) {
    if (!payload || !payload.id) return;
    if (!isStaffSession.value) return;

    const durSec = Number(payload.durationSeconds);
    const totalMs = Number.isFinite(durSec) ? (durSec <= 0 ? 0 : durSec * 1000) : 15000;

    const existingIdx = bubbles.value.findIndex((b) => b.id === payload.id);
    const item = {
        ...payload,
        totalMs,
        remainingMs: totalMs,
    };

    if (existingIdx >= 0) {
        bubbles.value.splice(existingIdx, 1, item);
    } else {
        bubbles.value.unshift(item);
        if (bubbles.value.length > 4) {
            bubbles.value.pop();
        }
    }

    if (payload.soundEnabled !== false) {
        playBotChime();
    }
}

function dismissBubble(id) {
    bubbles.value = bubbles.value.filter((b) => b.id !== id);
    hoveredIds.value.delete(id);
}

function openDetails(bubble) {
    selectedReminder.value = bubble;
}

function closeDetails() {
    selectedReminder.value = null;
}

function navigateToTarget(reminder) {
    if (!reminder) return;
    const kind = reminder.kind;
    closeDetails();
    dismissBubble(reminder.id);

    if (isAdminOrCaja.value && typeof window.switchAdminTab === 'function') {
        if (typeof window.switchView === 'function') {
            window.switchView('admin');
        }
        if (kind === 'reservation') {
            window.switchAdminTab('reservations');
        } else {
            window.switchAdminTab('orders');
        }
    }
}

function setHover(id, hovering) {
    const next = new Set(hoveredIds.value);
    if (hovering) next.add(id);
    else next.delete(id);
    hoveredIds.value = next;
}

function formatCop(val) {
    return `$${Math.round(Number(val) || 0).toLocaleString('es-CO')}`;
}

function handleReminderSocket(payload) {
    addReminderBubble(payload);
}

function ensureSocketBound() {
    const sock = getSocket() || window.socket;
    if (sock && sock !== boundSocket) {
        if (boundSocket) {
            boundSocket.off('digirest_bot_reminder', handleReminderSocket);
        }
        boundSocket = sock;
        boundSocket.on('digirest_bot_reminder', handleReminderSocket);
    }
}

onMounted(() => {
    ensureSocketBound();
    socketAttachTimer = setInterval(ensureSocketBound, 1500);

    tickTimer = setInterval(() => {
        if (bubbles.value.length === 0) return;
        const selectedId = selectedReminder.value?.id;
        const nextList = [];
        for (const b of bubbles.value) {
            if (b.totalMs <= 0) {
                nextList.push(b);
                continue;
            }
            const paused = hoveredIds.value.has(b.id) || selectedId === b.id;
            const remaining = paused ? b.remainingMs : b.remainingMs - TICK_MS;
            if (remaining > 0) {
                b.remainingMs = remaining;
                nextList.push(b);
            }
        }
        if (nextList.length !== bubbles.value.length) {
            bubbles.value = nextList;
        }
    }, TICK_MS);
});

onUnmounted(() => {
    if (socketAttachTimer) clearInterval(socketAttachTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (boundSocket) {
        boundSocket.off('digirest_bot_reminder', handleReminderSocket);
    }
});
</script>

<template>
    <div v-if="isStaffSession">
        <!-- Floating Top-Right Chat Bubbles (DigiRest Bot) -->
        <div
            class="fixed top-4 right-4 z-[9950] flex flex-col items-end gap-3 pointer-events-none w-[calc(100vw-2rem)] max-w-[365px]"
            aria-live="polite"
        >
            <TransitionGroup name="bot-bubble">
                <div
                    v-for="b in bubbles"
                    :key="b.id"
                    @mouseenter="setHover(b.id, true)"
                    @mouseleave="setHover(b.id, false)"
                    @click="openDetails(b)"
                    class="pointer-events-auto w-full cursor-pointer group relative"
                >
                    <!-- Solid Theme-Synced Speech Bubble Card (fondo aside + realce y contraste del sistema) -->
                    <div class="digirest-bot-card rounded-2xl rounded-tr-sm overflow-hidden transition-transform duration-200 group-hover:-translate-y-0.5">
                        <div class="p-3.5 flex items-start gap-3">
                            <!-- Circular Native DigiRest Logo Avatar -->
                            <div class="relative shrink-0 mt-0.5">
                                <div class="digirest-bot-avatar w-11 h-11 rounded-full bg-white p-1 shadow-md flex items-center justify-center overflow-hidden">
                                    <img
                                        src="/img/icon.png"
                                        alt="DigiRest Bot"
                                        class="w-full h-full object-contain rounded-full"
                                    />
                                </div>
                                <span class="digirest-bot-dot absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full animate-pulse"></span>
                            </div>

                            <!-- Message Content -->
                            <div class="flex-1 min-w-0">
                                <div class="flex items-center justify-between gap-2">
                                    <div class="flex items-center gap-1.5 min-w-0">
                                        <span class="text-xs font-extrabold tracking-tight truncate digirest-bot-text">DigiRest Bot</span>
                                        <span class="digirest-bot-badge px-2 py-0.5 rounded-full text-[10px] font-extrabold shrink-0">
                                            {{ b.badge }}
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        @click.stop="dismissBubble(b.id)"
                                        class="digirest-bot-close w-6 h-6 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                                        title="Cerrar aviso"
                                    >
                                        <i class="fas fa-times text-[11px]"></i>
                                    </button>
                                </div>

                                <p class="text-[11px] font-bold mt-0.5 truncate digirest-bot-accent">
                                    {{ b.title }}
                                </p>
                                <p class="text-xs leading-snug mt-1 digirest-bot-text">
                                    {{ b.message }}
                                </p>
                                <p class="text-[10px] mt-1.5 flex items-center gap-1 digirest-bot-muted">
                                    <i class="fas fa-hand-pointer text-[9px] digirest-bot-accent"></i>
                                    <span>Haz clic para ver detalles completos</span>
                                </p>
                            </div>
                        </div>

                        <!-- Progress Bar -->
                        <div v-if="b.totalMs > 0" class="digirest-bot-progress-track h-1 w-full">
                            <div
                                class="digirest-bot-progress-fill h-full transition-all duration-200 ease-linear"
                                :style="{ width: Math.max(0, Math.min(100, (b.remainingMs / b.totalMs) * 100)) + '%' }"
                            ></div>
                        </div>
                    </div>
                </div>
            </TransitionGroup>
        </div>

        <!-- Detail Modal when clicking any DigiRest Bot bubble -->
        <div
            v-if="selectedReminder"
            @click.self="closeDetails"
            class="fixed inset-0 z-[9995] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
        >
            <div class="digirest-bot-modal w-full max-w-md rounded-3xl shadow-2xl overflow-hidden">
                <!-- Header -->
                <div class="p-5 flex items-center justify-between gap-3 digirest-bot-divider">
                    <div class="flex items-center gap-3 min-w-0">
                        <div class="digirest-bot-avatar w-12 h-12 rounded-full bg-white p-1 shrink-0 overflow-hidden shadow-md">
                            <img src="/img/icon.png" alt="DigiRest Bot" class="w-full h-full object-contain rounded-full" />
                        </div>
                        <div class="min-w-0">
                            <div class="flex items-center gap-2">
                                <span class="text-sm font-extrabold digirest-bot-text">DigiRest Bot</span>
                                <span class="digirest-bot-badge px-2 py-0.5 rounded-full text-[10px] font-extrabold">
                                    {{ selectedReminder.kind === 'reservation' ? 'Reserva' : 'Pedido' }}
                                </span>
                            </div>
                            <p class="text-xs truncate mt-0.5 digirest-bot-muted">{{ selectedReminder.title }}</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        @click="closeDetails"
                        class="digirest-bot-close w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer"
                    >
                        <i class="fas fa-times text-xs"></i>
                    </button>
                </div>

                <!-- Body: Reservation Details -->
                <div v-if="selectedReminder.kind === 'reservation'" class="p-5 space-y-3.5 text-xs">
                    <div class="grid grid-cols-2 gap-2.5">
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Cliente</span>
                            <span class="block font-bold mt-0.5 digirest-bot-text">{{ selectedReminder.details?.clientName }}</span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Teléfono</span>
                            <span class="block font-mono font-bold mt-0.5 digirest-bot-accent">{{ selectedReminder.details?.phone || 'Sin teléfono' }}</span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Hora de Reserva</span>
                            <span class="block font-bold mt-0.5 digirest-bot-accent">{{ selectedReminder.details?.reservationDateFormatted }}</span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Mesa / Personas</span>
                            <span class="block font-bold mt-0.5 digirest-bot-text">
                                {{ selectedReminder.details?.tableNum ? `Mesa ${selectedReminder.details.tableNum}` : 'Por asignar' }} · {{ selectedReminder.details?.pax || 1 }} pers.
                            </span>
                        </div>
                    </div>

                    <div v-if="selectedReminder.details?.observation" class="digirest-bot-subcard p-3 rounded-xl">
                        <span class="block text-[10px] uppercase digirest-bot-muted">Observaciones</span>
                        <p class="mt-1 leading-relaxed digirest-bot-text">{{ selectedReminder.details.observation }}</p>
                    </div>
                </div>

                <!-- Body: Stalled Order Details -->
                <div v-else class="p-5 space-y-3.5 text-xs">
                    <div class="grid grid-cols-2 gap-2.5">
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Ticket &amp; Tipo</span>
                            <span class="block font-mono font-bold mt-0.5 digirest-bot-text">
                                #{{ selectedReminder.details?.orderId }} · {{ selectedReminder.details?.type }}
                            </span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Estado Actual</span>
                            <span class="block font-bold mt-0.5 digirest-bot-accent">
                                {{ selectedReminder.details?.status }} ({{ selectedReminder.details?.elapsedMinutes }} min)
                            </span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">
                                {{ (selectedReminder.details?.type === 'Local' && selectedReminder.details?.tableNum && (!selectedReminder.details?.clientName || ['cliente', 'cliente final', 'consumidor final'].includes(String(selectedReminder.details.clientName).trim().toLowerCase()) || String(selectedReminder.details.clientName).startsWith('Mesa '))) ? 'Mesa' : 'Cliente' }}
                            </span>
                            <span class="block font-bold mt-0.5 digirest-bot-text">
                                {{ (selectedReminder.details?.type === 'Local' && selectedReminder.details?.tableNum && (!selectedReminder.details?.clientName || ['cliente', 'cliente final', 'consumidor final'].includes(String(selectedReminder.details.clientName).trim().toLowerCase()) || String(selectedReminder.details.clientName).startsWith('Mesa '))) ? `Mesa ${selectedReminder.details.tableNum}` : selectedReminder.details?.clientName }}
                            </span>
                            <span
                                v-if="selectedReminder.details?.phone && !(selectedReminder.details?.type === 'Local' && ['3000000000', '573000000000', '0000000000'].includes(String(selectedReminder.details.phone).replace(/\D/g, '')))"
                                class="block font-mono text-[10px] digirest-bot-muted"
                            >{{ selectedReminder.details.phone }}</span>
                        </div>
                        <div class="digirest-bot-subcard p-3 rounded-xl">
                            <span class="block text-[10px] uppercase digirest-bot-muted">Total Pedido</span>
                            <span class="block font-mono font-bold mt-0.5 digirest-bot-accent">{{ formatCop(selectedReminder.details?.total) }}</span>
                        </div>
                    </div>

                    <div v-if="selectedReminder.details?.address || selectedReminder.details?.tableNum" class="digirest-bot-subcard p-3 rounded-xl">
                        <span class="block text-[10px] uppercase digirest-bot-muted">Destino / Mesa</span>
                        <p class="mt-0.5 digirest-bot-text">
                            {{ selectedReminder.details?.tableNum ? `Mesa ${selectedReminder.details.tableNum}` : selectedReminder.details?.address }}
                            <span v-if="selectedReminder.details?.deliveryZone" class="digirest-bot-muted"> ({{ selectedReminder.details.deliveryZone }})</span>
                        </p>
                    </div>

                    <div v-if="Array.isArray(selectedReminder.details?.items) && selectedReminder.details.items.length > 0" class="digirest-bot-subcard p-3 rounded-xl space-y-1.5">
                        <span class="block text-[10px] uppercase digirest-bot-muted">Productos</span>
                        <div v-for="(it, idx) in selectedReminder.details.items" :key="idx" class="flex items-center justify-between gap-2 digirest-bot-text">
                            <span class="truncate">{{ it.qty }}x {{ it.name }} <span v-if="it.variantName" class="digirest-bot-muted">({{ it.variantName }})</span></span>
                            <span class="font-mono digirest-bot-muted shrink-0">{{ formatCop(it.price * it.qty) }}</span>
                        </div>
                    </div>

                    <div v-if="selectedReminder.details?.notes" class="digirest-bot-subcard p-3 rounded-xl">
                        <span class="block text-[10px] uppercase digirest-bot-muted">Notas</span>
                        <p class="mt-0.5 digirest-bot-text">{{ selectedReminder.details.notes }}</p>
                    </div>
                </div>

                <!-- Footer Actions -->
                <div class="p-4 flex items-center gap-2.5 digirest-bot-footer">
                    <button
                        type="button"
                        @click="dismissBubble(selectedReminder.id); closeDetails()"
                        class="digirest-bot-subcard flex-1 py-2.5 rounded-xl text-xs font-bold cursor-pointer transition-opacity hover:opacity-90 digirest-bot-text"
                    >
                        Entendido
                    </button>
                    <button
                        v-if="isAdminOrCaja"
                        type="button"
                        @click="navigateToTarget(selectedReminder)"
                        class="digirest-bot-cta flex-1 py-2.5 rounded-xl text-xs font-extrabold cursor-pointer transition-opacity hover:opacity-95 flex items-center justify-center gap-1.5 shadow-md"
                    >
                        <i :class="['fas', selectedReminder.kind === 'reservation' ? 'fa-calendar-alt' : 'fa-receipt']"></i>
                        {{ selectedReminder.kind === 'reservation' ? 'Ir a Reservas' : 'Ir a Pedidos' }}
                    </button>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.digirest-bot-card,
.digirest-bot-modal {
    background-color: var(--system-bg-aside, #0b1329);
    color: var(--sidebar-text, #ffffff);
    border: 1px solid var(--sidebar-accent-border, rgba(255, 255, 255, 0.22));
    box-shadow: 0 18px 42px -12px rgba(0, 0, 0, 0.45);
}

.digirest-bot-text {
    color: var(--sidebar-text, #ffffff);
}

.digirest-bot-muted {
    color: var(--sidebar-muted, rgba(255, 255, 255, 0.78));
}

.digirest-bot-accent {
    color: var(--sidebar-accent-safe, var(--system-primary, #f59e0b));
}

.digirest-bot-avatar {
    border: 2px solid var(--sidebar-accent-safe, var(--system-primary, #f59e0b));
}

.digirest-bot-dot {
    background-color: var(--sidebar-accent-safe, var(--system-primary, #f59e0b));
    border: 2px solid var(--system-bg-aside, #0b1329);
}

.digirest-bot-badge,
.digirest-bot-cta {
    background-color: var(--system-primary, #f59e0b);
    color: var(--system-primary-contrast-text, var(--system-secondary, #ffffff));
    border: 1px solid var(--sidebar-accent-border, rgba(255, 255, 255, 0.25));
}

.digirest-bot-close {
    background-color: var(--sidebar-inactive-bg, rgba(255, 255, 255, 0.08));
    color: var(--sidebar-text, #ffffff);
}

.digirest-bot-close:hover {
    background-color: var(--sidebar-inactive-hover-bg, rgba(255, 255, 255, 0.16));
}

.digirest-bot-subcard {
    background-color: var(--sidebar-inactive-bg, rgba(255, 255, 255, 0.07));
    border: 1px solid var(--sidebar-inactive-border, rgba(255, 255, 255, 0.14));
}

.digirest-bot-divider {
    border-bottom: 1px solid var(--sidebar-border, rgba(255, 255, 255, 0.14));
}

.digirest-bot-footer {
    border-top: 1px solid var(--sidebar-border, rgba(255, 255, 255, 0.14));
}

.digirest-bot-progress-track {
    background-color: var(--sidebar-inactive-bg, rgba(255, 255, 255, 0.12));
}

.digirest-bot-progress-fill {
    background-color: var(--sidebar-accent-safe, var(--system-primary, #f59e0b));
}

.bot-bubble-enter-active,
.bot-bubble-leave-active {
    transition: all 0.28s cubic-bezier(0.22, 1, 0.36, 1);
}
.bot-bubble-enter-from {
    opacity: 0;
    transform: translateX(28px) scale(0.95);
}
.bot-bubble-leave-to {
    opacity: 0;
    transform: translateX(24px) scale(0.96);
}
</style>
