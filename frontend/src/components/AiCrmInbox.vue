<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { ApiClient } from '@/legacy/services/api-client.js';
import { getSocket } from '@/legacy/services/order-service.js';
import { toast, showConfirmModal } from '@/legacy/components/ui.js';
import { useUiStore } from '@/stores/ui.js';

const props = defineProps({
    templates: {
        type: Array,
        default: () => [],
    },
    isAdmin: {
        type: Boolean,
        default: true,
    },
    popout: {
        type: Boolean,
        default: false,
    },
});

function openInboxPopout() {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'crm-inbox');
    url.searchParams.delete('track');
    const win = window.open(
        url.toString(),
        'digirest_crm_inbox_popout',
        'popup=yes,width=1180,height=780,resizable=yes,scrollbars=yes'
    );
    if (!win) {
        toast('Tu navegador bloqueó la ventana emergente. Permite ventanas emergentes para DigiRest.', 'warning');
    } else {
        win.focus();
    }
}

const emit = defineEmits(['open-templates']);
const uiStore = useUiStore();

const conversations = ref([]);
const selectedId = ref(null);
const selectedConv = ref(null);
const selectedCustomer = ref(null);
const recentOrders = ref([]);
const messages = ref([]);

const statusFilter = ref('all');
const searchQuery = ref('');
const isLoadingList = ref(false);
const isLoadingMoreList = ref(false);
const conversationsHasMore = ref(false);
const conversationsNextOffset = ref(0);
const isLoadingThread = ref(false);
const isLoadingOlderMessages = ref(false);
const messagesHasMore = ref(false);
const oldestMessageRowId = ref(0);
const isSending = ref(false);
const isUpdatingMode = ref(false);
const selectionMode = ref(false);
const selectedMessageIds = ref([]);
const isDeletingMessages = ref(false);

const draftMessage = ref('');
const editingName = ref(false);
const draftContactName = ref('');
const savingName = ref(false);
const syncingContacts = ref(false);

async function triggerSyncContacts() {
    if (syncingContacts.value) return;
    syncingContacts.value = true;
    try {
        const res = await ApiClient.post('/ai-crm/sync-contacts', {});
        toast(res?.message || 'Solicitud enviada a Meta para sincronizar nombres de contactos.', 'success');
        setTimeout(() => { loadConversations(); }, 3500);
    } catch (err) {
        toast(err?.message || 'No se pudo solicitar la sincronización de contactos.', 'error');
    } finally {
        syncingContacts.value = false;
    }
}
const simComposerRole = ref('customer');
const useTemplateComposer = ref(false);
const selectedTemplateKey = ref('');
const templateParams = ref([]);
const threadEl = ref(null);

// Simulator & Context Inspector Drawer
const showSimulator = ref(false);
const simPhone = ref('573000000000');
const simMessage = ref('');
const simSaveToInbox = ref(true);
const isRunningSim = ref(false);
const simResult = ref(null);
const showContextPreview = ref(false);
const contextPreviewText = ref('');
const isLoadingContext = ref(false);

const statusTabs = [
    { key: 'all', label: 'Todos' },
    { key: 'bot', label: 'Bot IA' },
    { key: 'human', label: 'Humano' },
    { key: 'muted', label: 'Silenciados' },
    { key: 'closed', label: 'Cerrados' },
    { key: 'opted_out', label: 'Opt-Out' },
];

const approvedTemplates = computed(() =>
    (props.templates || []).filter((t) => !t.status || String(t.status).toUpperCase() === 'APPROVED')
);

const selectedTemplate = computed(() =>
    approvedTemplates.value.find((t) => `${t.name}::${t.language}` === selectedTemplateKey.value) || null
);

function getTemplateVarCount(tpl) {
    const body = String(tpl?.body_text || '');
    const matches = [...body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1])).filter((n) => n > 0);
    return matches.length > 0 ? Math.max(...matches) : 0;
}

const selectedTemplateVarCount = computed(() => getTemplateVarCount(selectedTemplate.value));

const selectedTemplatePreview = computed(() => {
    const body = String(selectedTemplate.value?.body_text || '').trim();
    if (!body) return '';
    return body.replace(/\{\{(\d+)\}\}/g, (_, n) => {
        const val = String(templateParams.value[Number(n) - 1] ?? '').trim();
        return val || `{{${n}}}`;
    });
});

watch([selectedTemplateKey, () => selectedConv.value?.id], () => {
    const count = selectedTemplateVarCount.value;
    const next = Array.from({ length: count }, (_, idx) => {
        if (idx === 0 && selectedConv.value?.customer_name) {
            return String(selectedConv.value.customer_name).trim();
        }
        return '';
    });
    templateParams.value = next;
});

const totalUnread = computed(() =>
    conversations.value.reduce((acc, c) => acc + (Number(c.unread_count) || 0), 0)
);

const humanAttentionCount = computed(() =>
    conversations.value.filter((c) => Boolean(c.humanRequested || c.human_requested_at || c.status === 'human')).length
);

const humanRequestedCount = computed(() =>
    conversations.value.filter((c) => Boolean(c.humanRequested || c.human_requested_at)).length
);

let handoffSoundAudio = null;
function playHandoffAlertSound(payload) {
    if (typeof window === 'undefined') return;
    const dedupKey = `${payload?.conversationId || ''}_${payload?.requestedAt || ''}`;
    if (window.__digirestLastHandoffKey === dedupKey) return;
    window.__digirestLastHandoffKey = dedupKey;
    try {
        if (!handoffSoundAudio) {
            handoffSoundAudio = new Audio('/noti.mp3');
            handoffSoundAudio.volume = 0.85;
        }
        handoffSoundAudio.currentTime = 0;
        handoffSoundAudio.play().catch(() => {});
    } catch (_) {}
}

function extractError(err, fallback = 'Ocurrió un error inesperado.') {
    if (!err) return fallback;
    const raw = err.message || String(err);
    try {
        const parsed = JSON.parse(raw);
        return parsed.error || parsed.message || fallback;
    } catch {
        return raw || fallback;
    }
}

function scrollToBottom() {
    nextTick(() => {
        if (threadEl.value) {
            threadEl.value.scrollTop = threadEl.value.scrollHeight;
        }
    });
}

function convLastMsgTs(c) {
    const d1 = parseDateSafe(c?.last_message_at)?.getTime() || 0;
    const d2 = parseDateSafe(c?.last_customer_msg_at)?.getTime() || 0;
    return Math.max(d1, d2) || parseDateSafe(c?.created_at)?.getTime() || 0;
}

const sortedConversations = computed(() =>
    [...conversations.value].sort((a, b) => {
        const diff = convLastMsgTs(b) - convLastMsgTs(a);
        if (diff !== 0) return diff;
        const aUnread = Number(a?.unread_count || 0);
        const bUnread = Number(b?.unread_count || 0);
        if ((bUnread > 0 ? 1 : 0) !== (aUnread > 0 ? 1 : 0)) return bUnread > 0 ? 1 : -1;
        return bUnread - aUnread;
    })
);

function parseDateSafe(val) {
    if (!val) return null;
    const str = String(val).trim();
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str) ? str.replace(' ', 'T') + 'Z' : str;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
}

function formatTime(val) {
    const d = parseDateSafe(val);
    if (!d) return '';
    return d.toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });
}

function formatDateTime(val) {
    const d = parseDateSafe(val);
    if (!d) return '—';
    return d.toLocaleString('es-CO', { dateStyle: 'short', timeStyle: 'short' });
}

function formatCop(val) {
    return `$${Math.round(Number(val) || 0).toLocaleString('es-CO')}`;
}

function convBadge(conv) {
    if (!conv) return { text: '—', classes: 'bg-gray-100 text-gray-600' };
    if (conv.optedOut || conv.opted_out) return { text: 'Opt-Out', classes: 'bg-red-50 text-red-700 border-red-200' };
    if (conv.aiMuted || conv.ai_muted) return { text: 'IA Silenciada', classes: 'bg-gray-200 text-gray-800 border-gray-300' };
    if (conv.humanRequested || conv.human_requested_at) return { text: 'Solicita Humano', classes: 'bg-amber-500 text-white border-amber-600' };
    if (conv.status === 'human') return { text: 'Asesor Humano', classes: 'bg-indigo-50 text-indigo-700 border-indigo-200' };
    if (conv.status === 'closed') return { text: 'Cerrado', classes: 'bg-gray-100 text-gray-600 border-gray-200' };
    return { text: 'Bot IA', classes: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
}

function msgStatusIcon(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'read') return 'fas fa-check-double text-sky-400';
    if (s === 'delivered') return 'fas fa-check-double text-gray-400';
    if (s === 'failed') return 'fas fa-exclamation-circle text-red-400';
    if (s === 'simulated') return 'fas fa-flask text-amber-300';
    if (s === 'app_echo') return 'fas fa-mobile-alt text-gray-300';
    return 'fas fa-check text-gray-400';
}

async function loadConversations(append = false) {
    if (append) {
        if (isLoadingMoreList.value || !conversationsHasMore.value) return;
        isLoadingMoreList.value = true;
    } else {
        isLoadingList.value = true;
        conversationsNextOffset.value = 0;
    }
    try {
        const params = new URLSearchParams();
        if (statusFilter.value && statusFilter.value !== 'all') params.set('status', statusFilter.value);
        if (searchQuery.value.trim()) params.set('q', searchQuery.value.trim());
        params.set('limit', '50');
        params.set('offset', String(append ? conversationsNextOffset.value : 0));
        const res = await ApiClient.get(`/ai-crm/conversations?${params.toString()}`);
        const page = Array.isArray(res?.data) ? res.data : [];
        if (append) {
            const existingIds = new Set(conversations.value.map((c) => c.id));
            for (const item of page) {
                if (!existingIds.has(item.id)) conversations.value.push(item);
            }
        } else {
            conversations.value = page;
        }
        conversationsHasMore.value = Boolean(res?.hasMore);
        conversationsNextOffset.value = Number(res?.nextOffset ?? conversations.value.length);
    } catch (err) {
        toast(extractError(err, 'No se pudieron cargar las conversaciones.'), 'error');
    } finally {
        isLoadingList.value = false;
        isLoadingMoreList.value = false;
    }
}

async function selectConversation(conv) {
    if (!conv?.id) return;
    editingName.value = false;
    draftContactName.value = '';
    selectedId.value = conv.id;
    useTemplateComposer.value = false;
    simComposerRole.value = 'customer';
    messagesHasMore.value = false;
    oldestMessageRowId.value = 0;
    isLoadingThread.value = true;
    try {
        const res = await ApiClient.get(`/ai-crm/conversations/${encodeURIComponent(conv.id)}/messages?limit=80`);
        selectedConv.value = res?.conversation || conv;
        selectedCustomer.value = res?.customer || null;
        recentOrders.value = Array.isArray(res?.recentOrders) ? res.recentOrders : [];
        messages.value = Array.isArray(res?.messages) ? res.messages : [];
        messagesHasMore.value = Boolean(res?.hasMore);
        oldestMessageRowId.value = Number(res?.oldestRowId || 0);
        // Update unread badge in list
        const idx = conversations.value.findIndex((c) => c.id === conv.id);
        if (idx >= 0) conversations.value[idx].unread_count = 0;
        scrollToBottom();
    } catch (err) {
        toast(extractError(err, 'No se pudo cargar el historial del chat.'), 'error');
    } finally {
        isLoadingThread.value = false;
    }
}

function startRename() {
    if (!selectedConv.value) return;
    draftContactName.value = String(selectedConv.value.customer_name || selectedConv.value.wa_phone || '').trim();
    editingName.value = true;
}

function cancelRename() {
    editingName.value = false;
    draftContactName.value = '';
}

async function saveContactName() {
    if (!selectedConv.value?.id || savingName.value) return;
    const name = draftContactName.value.trim();
    if (name.length < 2) {
        toast('Ingresa un nombre válido (mínimo 2 caracteres).', 'warning');
        return;
    }
    savingName.value = true;
    try {
        const res = await ApiClient.patch(`/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/name`, { name });
        const updatedName = String(res?.customerName || name);
        if (res?.conversation) {
            selectedConv.value = res.conversation;
            upsertConversationInList(res.conversation);
        } else {
            selectedConv.value.customer_name = updatedName;
            upsertConversationInList(selectedConv.value);
        }
        editingName.value = false;
        toast('Nombre del contacto actualizado.', 'success');
    } catch (err) {
        toast(extractError(err, 'No se pudo actualizar el nombre.'), 'error');
    } finally {
        savingName.value = false;
    }
}

function closeConversationPanel() {
    selectedId.value = null;
    selectedConv.value = null;
    selectedCustomer.value = null;
    recentOrders.value = [];
    messages.value = [];
    messagesHasMore.value = false;
    oldestMessageRowId.value = 0;
    selectionMode.value = false;
    selectedMessageIds.value = [];
    editingName.value = false;
    draftContactName.value = '';
}

function capsuleStateIcon(conv) {
    if (conv.optedOut || conv.opted_out) {
        return { icon: 'fas fa-ban', classes: 'bg-red-100 text-red-600' };
    }
    if (conv.aiMuted || conv.ai_muted) {
        return { icon: 'fas fa-comment-slash', classes: 'bg-gray-200 text-gray-700' };
    }
    if (conv.humanRequested || conv.human_requested_at) {
        return { icon: 'fas fa-headset animate-bounce', classes: 'bg-amber-500 text-white shadow-sm' };
    }
    if (conv.status === 'human') {
        return { icon: 'fas fa-user-tie', classes: 'bg-indigo-100 text-indigo-700' };
    }
    if (conv.status === 'closed') {
        return { icon: 'fas fa-check-circle', classes: 'bg-gray-100 text-gray-500' };
    }
    return { icon: 'fas fa-robot', classes: 'bg-emerald-100 text-emerald-700' };
}

async function loadOlderMessages() {
    if (!selectedConv.value?.id || isLoadingOlderMessages.value || !messagesHasMore.value || !oldestMessageRowId.value) return;
    isLoadingOlderMessages.value = true;
    const el = threadEl.value;
    const prevScrollHeight = el ? el.scrollHeight : 0;
    const prevScrollTop = el ? el.scrollTop : 0;
    try {
        const res = await ApiClient.get(
            `/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/messages?limit=80&beforeRowId=${oldestMessageRowId.value}`
        );
        const older = Array.isArray(res?.messages) ? res.messages : [];
        if (older.length > 0) {
            const existingIds = new Set(messages.value.map((m) => m.id));
            const uniqueOlder = older.filter((m) => !existingIds.has(m.id));
            messages.value = [...uniqueOlder, ...messages.value];
            await nextTick();
            if (el) {
                el.scrollTop = el.scrollHeight - prevScrollHeight + prevScrollTop;
            }
        }
        messagesHasMore.value = Boolean(res?.hasMore);
        if (res?.oldestRowId) oldestMessageRowId.value = Number(res.oldestRowId);
    } catch (err) {
        toast(extractError(err, 'No se pudieron cargar mensajes anteriores.'), 'error');
    } finally {
        isLoadingOlderMessages.value = false;
    }
}

function makeClientReqId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function sendTextMessage() {
    if (!selectedConv.value?.id || isSending.value) return;
    const text = draftMessage.value.trim();
    if (!text) return;

    const isSim = Boolean(selectedConv.value.isSimulated || selectedConv.value.is_simulated);
    const asCustomer = isSim && simComposerRole.value === 'customer';
    const clientRequestId = makeClientReqId();

    isSending.value = true;
    try {
        const res = await ApiClient.post(
            `/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/messages`,
            { content: text, asCustomer, clientRequestId },
            { timeoutMs: 45000 }
        );
        draftMessage.value = '';
        if (res?.conversation) {
            selectedConv.value = res.conversation;
            upsertConversationInList(res.conversation);
        }
        const incomingList = Array.isArray(res?.messages)
            ? res.messages
            : (res?.message ? [res.message] : []);
        for (const item of incomingList) {
            if (item && !messages.value.some((m) => m.id === item.id)) {
                messages.value.push(item);
            }
        }
        scrollToBottom();
    } catch (err) {
        if (err?.name === 'AbortError') {
            toast('La consulta tardó demasiado en responder. Actualizando el chat para verificar si ya fue procesada...', 'warning');
            await selectConversation(selectedConv.value);
        } else {
            toast(extractError(err, 'Error enviando mensaje.'), 'error');
        }
    } finally {
        isSending.value = false;
    }
}

async function deleteSimulatedChat() {
    if (!selectedConv.value?.id || !selectedConv.value?.isSimulated) return;
    try {
        const id = selectedConv.value.id;
        await ApiClient.delete(`/ai-crm/conversations/${encodeURIComponent(id)}`);
        conversations.value = conversations.value.filter((c) => c.id !== id);
        selectedId.value = null;
        selectedConv.value = null;
        messages.value = [];
        toast('Conversación de simulación eliminada.', 'success');
    } catch (err) {
        toast(extractError(err, 'No se pudo eliminar la simulación.'), 'error');
    }
}

function toggleSelectionMode() {
    if (!props.isAdmin) return;
    selectionMode.value = !selectionMode.value;
    selectedMessageIds.value = [];
}

function toggleMessageSelection(msgId) {
    if (!msgId) return;
    const idx = selectedMessageIds.value.indexOf(msgId);
    if (idx >= 0) {
        selectedMessageIds.value.splice(idx, 1);
    } else {
        selectedMessageIds.value.push(msgId);
    }
}

function toggleSelectAllMessages() {
    if (selectedMessageIds.value.length === messages.value.length) {
        selectedMessageIds.value = [];
    } else {
        selectedMessageIds.value = messages.value.map((m) => m.id).filter(Boolean);
    }
}

function confirmDeleteSelectedMessages() {
    if (!props.isAdmin || !selectedConv.value?.id || selectedMessageIds.value.length === 0 || isDeletingMessages.value) return;
    const convId = selectedConv.value.id;
    const idsToDelete = [...selectedMessageIds.value];
    showConfirmModal(
        'Eliminar mensajes seleccionados',
        `¿Eliminar ${idsToDelete.length} mensaje(s) del historial local en DigiRest? Esto no borra pedidos ni mensajes en el celular del cliente.`,
        async () => {
            isDeletingMessages.value = true;
            try {
                const res = await ApiClient.post(`/ai-crm/conversations/${encodeURIComponent(convId)}/messages/delete`, {
                    messageIds: idsToDelete,
                });
                const idSet = new Set(idsToDelete);
                messages.value = messages.value.filter((m) => !idSet.has(m.id));
                selectedMessageIds.value = [];
                selectionMode.value = false;
                if (res?.conversation) {
                    onSocketConversationUpdated(res.conversation);
                }
                toast(`${res?.deletedCount ?? idsToDelete.length} mensaje(s) eliminado(s).`, 'success');
            } catch (err) {
                toast(extractError(err, 'No se pudieron eliminar los mensajes.'), 'error');
            } finally {
                isDeletingMessages.value = false;
            }
        }
    );
}

function confirmClearConversation() {
    if (!props.isAdmin || !selectedConv.value?.id || isDeletingMessages.value) return;
    const convId = selectedConv.value.id;
    showConfirmModal(
        'Vaciar historial del chat',
        '¿Vaciar todos los mensajes de esta conversación en DigiRest? El cliente y sus pedidos se conservarán intactos.',
        async () => {
            isDeletingMessages.value = true;
            try {
                const res = await ApiClient.delete(`/ai-crm/conversations/${encodeURIComponent(convId)}/messages`);
                messages.value = [];
                selectedMessageIds.value = [];
                selectionMode.value = false;
                if (res?.conversation) {
                    onSocketConversationUpdated(res.conversation);
                }
                toast('Historial de mensajes vaciado.', 'success');
            } catch (err) {
                toast(extractError(err, 'No se pudo vaciar la conversación.'), 'error');
            } finally {
                isDeletingMessages.value = false;
            }
        },
        null,
        'Vaciar chat'
    );
}

async function sendTemplateMessage() {
    if (!selectedConv.value?.id || isSending.value) return;
    const tpl = selectedTemplate.value;
    if (!tpl) {
        toast('Selecciona una plantilla Meta aprobada.', 'error');
        return;
    }

    const expectedCount = selectedTemplateVarCount.value;
    const bodyParams = Array.from({ length: expectedCount }, (_, idx) =>
        String(templateParams.value[idx] ?? '').trim()
    );
    if (expectedCount > 0 && bodyParams.some((v) => !v)) {
        toast(`Completa todas las variables requeridas ({{1}} a {{${expectedCount}}}) antes de enviar.`, 'warning');
        return;
    }

    isSending.value = true;
    try {
        const res = await ApiClient.post(`/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/template`, {
            templateName: tpl.name,
            languageCode: tpl.language || 'es',
            bodyParams,
        });
        templateParams.value = Array.from({ length: expectedCount }, () => '');
        useTemplateComposer.value = false;
        if (res?.conversation) {
            selectedConv.value = res.conversation;
            upsertConversationInList(res.conversation);
        }
        if (res?.message && !messages.value.some((m) => m.id === res.message.id)) {
            messages.value.push(res.message);
            scrollToBottom();
        }
        toast('Plantilla enviada correctamente.', 'success');
    } catch (err) {
        toast(extractError(err, 'Error enviando plantilla Meta.'), 'error');
    } finally {
        isSending.value = false;
    }
}

async function changeMode(status, resetOptOut = false) {
    if (!selectedConv.value?.id || isUpdatingMode.value) return;
    isUpdatingMode.value = true;
    try {
        const res = await ApiClient.patch(`/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/mode`, {
            status,
            resetOptOut,
        });
        if (res?.conversation) {
            selectedConv.value = res.conversation;
            upsertConversationInList(res.conversation);
        }
        toast(
            status === 'bot'
                ? 'Bot IA reactivado en esta conversación.'
                : status === 'human'
                    ? 'Control humano activado (Bot en pausa).'
                    : 'Conversación marcada como cerrada.',
            'success'
        );
    } catch (err) {
        toast(extractError(err, 'No se pudo cambiar el modo de atención.'), 'error');
    } finally {
        isUpdatingMode.value = false;
    }
}

async function toggleAiMute() {
    if (!selectedConv.value?.id || isUpdatingMode.value) return;
    isUpdatingMode.value = true;
    const nextMuted = !(selectedConv.value.aiMuted || selectedConv.value.ai_muted);
    try {
        const res = await ApiClient.patch(`/ai-crm/conversations/${encodeURIComponent(selectedConv.value.id)}/mute`, {
            muted: nextMuted,
        });
        if (res?.conversation) {
            selectedConv.value = res.conversation;
            upsertConversationInList(res.conversation);
        }
        toast(
            nextMuted
                ? 'IA silenciada para este contacto. Seguirás recibiendo notificaciones normales.'
                : 'IA reactivada para este contacto.',
            'success'
        );
    } catch (err) {
        toast(extractError(err, 'No se pudo actualizar el silencio de IA.'), 'error');
    } finally {
        isUpdatingMode.value = false;
    }
}

async function loadContextPreview() {
    isLoadingContext.value = true;
    try {
        const phone = encodeURIComponent(simPhone.value.trim());
        const res = await ApiClient.get(`/ai-crm/context-preview?phone=${phone}`);
        contextPreviewText.value = res?.contextText || '';
        showContextPreview.value = true;
    } catch (err) {
        toast(extractError(err, 'No se pudo cargar el contexto del restaurante.'), 'error');
    } finally {
        isLoadingContext.value = false;
    }
}

async function runSimulation() {
    const text = simMessage.value.trim();
    if (!text || isRunningSim.value) return;
    isRunningSim.value = true;
    simResult.value = null;
    try {
        const res = await ApiClient.post('/ai-crm/simulator', {
            phone: simPhone.value.trim() || '573000000000',
            message: text,
            saveToInbox: simSaveToInbox.value,
            clientRequestId: makeClientReqId(),
        }, { timeoutMs: 45000 });
        simResult.value = res;
        simMessage.value = '';
        if (simSaveToInbox.value) {
            await loadConversations();
            if (res?.conversationId) {
                await selectConversation({ id: res.conversationId });
            }
        }
    } catch (err) {
        if (err?.name === 'AbortError') {
            toast('La IA tardó demasiado; actualizando conversaciones para verificar el resultado...', 'warning');
            await loadConversations();
        } else {
            toast(extractError(err, 'No se pudo ejecutar el simulador IA.'), 'error');
        }
    } finally {
        isRunningSim.value = false;
    }
}

function upsertConversationInList(conv) {
    if (!conv?.id) return;
    const idx = conversations.value.findIndex((c) => c.id === conv.id);
    if (idx >= 0) {
        conversations.value.splice(idx, 1);
    }
    conversations.value.unshift(conv);
}

// Socket.IO live handlers
function onSocketConversationUpdated(conv) {
    if (!conv?.id) return;
    upsertConversationInList(conv);
    if (selectedConv.value?.id === conv.id) {
        selectedConv.value = { ...selectedConv.value, ...conv };
    }
}

function onSocketMessageCreated(payload) {
    const conv = payload?.conversation;
    const msg = payload?.message;
    if (conv) onSocketConversationUpdated(conv);
    if (msg && selectedConv.value?.id === msg.conversation_id) {
        if (!messages.value.some((m) => m.id === msg.id)) {
            messages.value.push(msg);
            scrollToBottom();
        }
    }
}

function onSocketMessageStatus(payload) {
    if (!payload?.waMessageId) return;
    const target = messages.value.find((m) => m.wa_message_id === payload.waMessageId);
    if (target) {
        target.status = payload.status;
        if (payload.errorMessage) target.error_message = payload.errorMessage;
    }
}

function onSocketMessagesDeleted(payload) {
    if (!payload?.conversationId || selectedConv.value?.id !== payload.conversationId) return;
    if (payload.clearedAll) {
        messages.value = [];
        selectedMessageIds.value = [];
        selectionMode.value = false;
        return;
    }
    if (Array.isArray(payload.deletedIds) && payload.deletedIds.length > 0) {
        const idSet = new Set(payload.deletedIds);
        messages.value = messages.value.filter((m) => !idSet.has(m.id));
        selectedMessageIds.value = selectedMessageIds.value.filter((id) => !idSet.has(id));
    }
}

function onSocketHumanHandoff(payload) {
    if (!payload?.conversationId) return;
    const existing = conversations.value.find((c) => c.id === payload.conversationId);
    if (existing) {
        onSocketConversationUpdated({
            ...existing,
            status: 'human',
            human_requested_at: payload.requestedAt || new Date().toISOString(),
            humanRequested: true,
        });
    } else {
        loadConversations();
    }
    const alreadyAlerted = window.__digirestLastHandoffKey === `${payload.conversationId}_${payload.requestedAt || ''}`;
    playHandoffAlertSound(payload);
    if (!alreadyAlerted) {
        toast(`🙋 ${payload.customerName || payload.waPhone} solicita un asesor humano en WhatsApp`, 'warning');
    }
}

let searchDebounce = null;
watch(searchQuery, () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(loadConversations, 280);
});

watch(selectedId, () => {
    selectionMode.value = false;
    selectedMessageIds.value = [];
});

watch(statusFilter, () => {
    loadConversations();
});

function handleTabRefresh() {
    loadConversations();
    if (selectedConv.value?.id) {
        selectConversation(selectedConv.value);
    }
}

onMounted(() => {
    loadConversations();
    const sock = getSocket() || window.socket;
    if (sock) {
        sock.on('crm_conversation_updated', onSocketConversationUpdated);
        sock.on('crm_message_created', onSocketMessageCreated);
        sock.on('crm_message_status', onSocketMessageStatus);
        sock.on('crm_messages_deleted', onSocketMessagesDeleted);
        sock.on('crm_human_handoff_requested', onSocketHumanHandoff);
    }
    window.addEventListener('digirest:ai-crm-tab-opened', handleTabRefresh);
});

onUnmounted(() => {
    clearTimeout(searchDebounce);
    const sock = getSocket() || window.socket;
    if (sock) {
        sock.off('crm_conversation_updated', onSocketConversationUpdated);
        sock.off('crm_message_created', onSocketMessageCreated);
        sock.off('crm_message_status', onSocketMessageStatus);
        sock.off('crm_messages_deleted', onSocketMessagesDeleted);
        sock.off('crm_human_handoff_requested', onSocketHumanHandoff);
    }
    window.removeEventListener('digirest:ai-crm-tab-opened', handleTabRefresh);
});
</script>

<template>
    <div class="space-y-2.5">
        <!-- Top Utility Bar -->
        <div class="bg-white px-3 py-2 rounded-xl shadow-sm border border-gray-100 flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
                <button
                    v-for="tab in statusTabs"
                    :key="tab.key"
                    type="button"
                    @click="statusFilter = tab.key"
                    :class="[
                        'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer inline-flex items-center gap-1.5',
                        statusFilter === tab.key
                            ? 'bg-gray-900 text-white shadow-xs'
                            : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    ]"
                >
                    <span>{{ tab.label }}</span>
                    <span
                        v-if="tab.key === 'human' && (humanRequestedCount > 0 || humanAttentionCount > 0)"
                        :class="[
                            'px-1.5 py-0.5 rounded-full text-[9.5px] font-extrabold',
                            humanRequestedCount > 0
                                ? 'bg-amber-500 text-white animate-pulse'
                                : (statusFilter === 'human' ? 'bg-white/20 text-white' : 'bg-indigo-100 text-indigo-700')
                        ]"
                    >
                        {{ humanRequestedCount > 0 ? humanRequestedCount : humanAttentionCount }}
                    </span>
                </button>
                <span v-if="totalUnread > 0" class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                    {{ totalUnread }} sin leer
                </span>
            </div>

            <div class="flex flex-wrap items-center gap-1.5">
                <button
                    v-if="isAdmin && uiStore.hasFeature('aiCrmBot')"
                    type="button"
                    @click="showSimulator = !showSimulator"
                    :class="[
                        'px-2.5 py-1.5 rounded-lg text-[11px] font-bold flex items-center gap-1.5 border transition-all cursor-pointer',
                        showSimulator
                            ? 'bg-indigo-600 text-white border-indigo-600'
                            : 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
                    ]"
                >
                    <i class="fas fa-flask"></i>
                    {{ showSimulator ? 'Ocultar Simulador' : 'Simulador IA' }}
                </button>
                <button
                    v-if="isAdmin"
                    type="button"
                    @click="triggerSyncContacts"
                    :disabled="syncingContacts"
                    class="px-2.5 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Solicita a Meta Coexistence los nombres de tu agenda de WhatsApp Business (smb_app_state_sync)"
                >
                    <i :class="['fas fa-address-book', syncingContacts ? 'fa-spin' : '']"></i>
                    {{ syncingContacts ? 'Sincronizando...' : 'Sincronizar contactos' }}
                </button>
                <button
                    type="button"
                    @click="loadConversations"
                    :disabled="isLoadingList"
                    class="px-2.5 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                >
                    <i :class="['fas fa-sync-alt', isLoadingList ? 'fa-spin' : '']"></i>
                    Actualizar
                </button>
                <button
                    v-if="!popout"
                    type="button"
                    @click="openInboxPopout"
                    class="px-2.5 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                    title="Abrir la lista de chats y conversaciones en una ventana independiente"
                >
                    <i class="fas fa-up-right-from-square"></i>
                    <span class="hidden sm:inline">Ventana aparte</span>
                </button>
            </div>
        </div>

        <!-- Local AI Simulator & Live Context Drawer -->
        <div v-if="isAdmin && showSimulator && uiStore.hasFeature('aiCrmBot')" class="bg-white p-5 rounded-2xl shadow-sm border border-indigo-100 space-y-4">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                    <h3 class="text-sm font-bold text-gray-800 flex items-center gap-2">
                        <i class="fas fa-robot text-indigo-600"></i>
                        Simulador Local de Respuestas IA (Conectado a tu Menú y Horarios Reales)
                    </h3>
                    <p class="text-xs text-gray-500 mt-0.5">
                        Prueba cómo responde el bot con los platos, precios, domicilios y reglas actuales sin gastar mensajes en Meta.
                    </p>
                </div>
                <button
                    type="button"
                    @click="loadContextPreview"
                    :disabled="isLoadingContext"
                    class="px-3 py-1.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold cursor-pointer shrink-0"
                >
                    <i class="fas fa-eye mr-1"></i>
                    {{ isLoadingContext ? 'Cargando...' : 'Ver Contexto que lee la IA' }}
                </button>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
                <div>
                    <label class="block text-[11px] font-bold text-gray-600 mb-1">Teléfono cliente prueba</label>
                    <input
                        v-model="simPhone"
                        type="text"
                        placeholder="573000000000"
                        class="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs font-mono"
                    />
                </div>
                <div class="md:col-span-2">
                    <label class="block text-[11px] font-bold text-gray-600 mb-1">Mensaje simulado del cliente</label>
                    <input
                        v-model="simMessage"
                        @keyup.enter="runSimulation"
                        type="text"
                        placeholder="Ej: Hola, ¿qué platos tienen hoy y cuánto vale el domicilio?"
                        class="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs"
                    />
                </div>
                <div class="flex items-center gap-2">
                    <button
                        type="button"
                        @click="runSimulation"
                        :disabled="isRunningSim || !simMessage.trim()"
                        class="w-full btn-system-primary px-4 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                        <i :class="['fas', isRunningSim ? 'fa-spinner fa-spin' : 'fa-paper-plane']"></i>
                        {{ isRunningSim ? 'Generando...' : 'Probar IA' }}
                    </button>
                </div>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <label class="inline-flex items-center gap-2 text-gray-600 cursor-pointer">
                    <input v-model="simSaveToInbox" type="checkbox" class="accent-gray-900 rounded" />
                    Guardar conversación simulada en la Bandeja En Vivo
                </label>
                <span v-if="simResult" class="text-[11px] font-semibold text-indigo-700">
                    Acción detectada: <code class="font-mono bg-indigo-50 px-1.5 py-0.5 rounded">{{ simResult.action }}</code>
                    <span v-if="simResult.reason"> ({{ simResult.reason }})</span>
                </span>
            </div>

            <div v-if="simResult?.reply" class="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 whitespace-pre-line">
                <strong class="block text-[11px] uppercase tracking-wider text-emerald-700 mb-1">Respuesta generada por la IA:</strong>
                {{ simResult.reply }}
            </div>

            <div v-if="showContextPreview" class="p-3.5 rounded-xl bg-gray-900 text-gray-100 text-[11px] font-mono max-h-64 overflow-y-auto whitespace-pre-wrap relative">
                <button
                    type="button"
                    @click="showContextPreview = false"
                    class="sticky top-0 float-right px-2 py-1 rounded bg-gray-700 hover:bg-gray-600 text-white text-[10px] cursor-pointer"
                >
                    Cerrar
                </button>
                {{ contextPreviewText }}
            </div>
        </div>

        <!-- Main Capsules + Sliding Chat Column -->
        <div
            :class="[
                'crm-split-shell bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden transition-all duration-300',
                popout ? 'is-popout' : ''
            ]"
        >
            <!-- Capsules Area (Full width when no chat open; 50% left split on desktop when a chat opens) -->
            <div
                :class="[
                    'crm-capsules-pane',
                    selectedConv ? 'is-split' : ''
                ]"
            >
                <div class="p-2.5 border-b border-gray-100 flex items-center justify-between gap-2 bg-gray-50/40">
                    <div class="relative flex-1 min-w-0">
                        <i class="fas fa-search absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-[11px]"></i>
                        <input
                            v-model="searchQuery"
                            type="text"
                            placeholder="Buscar cliente, teléfono o mensaje..."
                            class="w-full pl-7 pr-2.5 py-1.5 rounded-xl bg-white border border-gray-200 text-[11px] focus:outline-none focus:ring-2 focus:ring-gray-900/10"
                        />
                    </div>
                    <span class="text-[10px] font-bold text-gray-400 shrink-0 px-1.5">
                        {{ conversations.length }} chat{{ conversations.length === 1 ? '' : 's' }}
                    </span>
                </div>

                <div v-if="conversations.length === 0" class="flex-1 flex flex-col items-center justify-center p-6 text-center text-gray-400">
                    <i class="fab fa-whatsapp text-3xl mb-2 text-gray-300"></i>
                    <p class="text-xs font-bold text-gray-600">Sin conversaciones todavía</p>
                    <p class="text-[11px] mt-0.5 max-w-xs">
                        Cuando recibas mensajes de WhatsApp por Meta o uses el <strong>Simulador IA</strong> aparecerán como cápsulas aquí en tiempo real.
                    </p>
                </div>

                <div v-else class="flex-1 overflow-y-auto p-2.5">
                    <div
                        :class="[
                            'crm-capsules-grid',
                            selectedConv ? 'is-split' : ''
                        ]"
                    >
                        <div
                            v-for="conv in sortedConversations"
                            :key="conv.id"
                            @click="selectConversation(conv)"
                            :class="[
                                'relative h-[64px] rounded-xl border px-2.5 py-1.5 flex flex-col justify-between transition-all duration-200 cursor-pointer select-none overflow-hidden',
                                (conv.humanRequested || conv.human_requested_at)
                                    ? 'bg-amber-50/90 border-amber-400 shadow-xs ring-1 ring-amber-300/60'
                                    : (selectedId === conv.id
                                        ? 'bg-gray-100 border-gray-400 shadow-xs'
                                        : 'bg-white border-gray-200/90 hover:border-gray-300 hover:shadow-xs')
                            ]"
                        >
                            <!-- Row 1: State Icon + Truncated Name + Unread Count -->
                            <div class="flex items-center gap-1.5 min-w-0">
                                <span
                                    :class="[
                                        'w-6 h-6 rounded-full flex items-center justify-center shrink-0 text-[10px]',
                                        capsuleStateIcon(conv).classes
                                    ]"
                                    :title="convBadge(conv).text"
                                >
                                    <i :class="capsuleStateIcon(conv).icon"></i>
                                </span>
                                <span class="text-[11px] font-bold text-gray-800 truncate flex-1 min-w-0" :title="conv.customer_name || conv.wa_phone">
                                    {{ conv.customer_name || conv.wa_phone }}
                                </span>
                                <span
                                    v-if="conv.unread_count > 0"
                                    class="min-w-[18px] h-[18px] px-1 rounded-full bg-emerald-600 text-white text-[9.5px] font-extrabold inline-flex items-center justify-center shrink-0 shadow-xs"
                                    :title="`${conv.unread_count} mensaje(s) sin leer`"
                                >
                                    {{ conv.unread_count > 99 ? '99+' : conv.unread_count }}
                                </span>
                            </div>

                            <!-- Row 2: Compact Status Hint + Time -->
                            <div class="flex items-center justify-between gap-1 text-[9.5px]">
                                <div class="flex items-center gap-1 min-w-0 truncate">
                                    <span
                                        v-if="conv.humanRequested || conv.human_requested_at"
                                        class="font-bold text-amber-800 animate-pulse truncate"
                                    >
                                        Humano
                                    </span>
                                    <span
                                        v-else-if="conv.aiMuted || conv.ai_muted"
                                        class="px-1 py-0 rounded bg-gray-200 text-gray-700 font-bold"
                                        title="IA silenciada para este contacto"
                                    >
                                        Silenciado
                                    </span>
                                    <span v-else-if="conv.isSimulated || conv.is_simulated" class="px-1 py-0 rounded bg-indigo-50 text-indigo-700 font-bold">
                                        Sim
                                    </span>
                                    <span
                                        v-else
                                        :class="[
                                            'px-1 py-0 rounded font-semibold',
                                            conv.within24h ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                                        ]"
                                    >
                                        {{ conv.within24h ? '24h' : '>24h' }}
                                    </span>
                                </div>
                                <span class="text-gray-400 font-medium shrink-0">{{ formatTime(conv.last_message_at) }}</span>
                            </div>
                        </div>
                    </div>

                    <div v-if="conversationsHasMore" class="mt-3 text-center">
                        <button
                            type="button"
                            @click="loadConversations(true)"
                            :disabled="isLoadingMoreList"
                            class="px-4 py-1.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-[11px] font-bold text-gray-600 cursor-pointer disabled:opacity-50"
                        >
                            <i :class="['fas mr-1', isLoadingMoreList ? 'fa-spinner fa-spin' : 'fa-chevron-down']"></i>
                            {{ isLoadingMoreList ? 'Cargando...' : 'Cargar más conversaciones' }}
                        </button>
                    </div>
                </div>
            </div>

            <!-- Sliding Right Column: Active Thread (50% on desktop when a conversation is opened) -->
            <div v-if="selectedConv" class="crm-thread-pane bg-white">
                    <!-- Conversation Header (Compact 2-row layout for 50% split) -->
                    <div class="crm-thread-header border-b border-gray-100 bg-gray-50/80">
                        <div class="crm-thread-header-row">
                            <div class="crm-thread-identity">
                                <button
                                    type="button"
                                    @click="closeConversationPanel"
                                    class="crm-back-mobile w-6 h-6 rounded-lg border border-gray-200 bg-white hover:bg-gray-100 text-gray-600 items-center justify-center cursor-pointer shrink-0"
                                    title="Volver a conversaciones"
                                >
                                    <i class="fas fa-arrow-left text-[10px]"></i>
                                </button>
                                <template v-if="editingName">
                                    <input
                                        v-model="draftContactName"
                                        type="text"
                                        maxlength="80"
                                        class="min-w-0 flex-1 px-2 py-0.5 text-xs font-semibold text-gray-900 bg-white border border-indigo-500 rounded-md outline-none"
                                        placeholder="Nombre del contacto"
                                        @keyup.enter="saveContactName"
                                        @keyup.esc="cancelRename"
                                    />
                                    <button
                                        type="button"
                                        :disabled="savingName"
                                        @click="saveContactName"
                                        class="w-5 h-5 inline-flex items-center justify-center rounded border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 cursor-pointer shrink-0 disabled:opacity-50"
                                        title="Guardar nombre"
                                    >
                                        <i class="fas fa-check text-[9.5px]"></i>
                                    </button>
                                    <button
                                        type="button"
                                        @click="cancelRename"
                                        class="w-5 h-5 inline-flex items-center justify-center rounded border border-gray-200 bg-white text-gray-500 hover:bg-gray-100 cursor-pointer shrink-0"
                                        title="Cancelar"
                                    >
                                        <i class="fas fa-times text-[9.5px]"></i>
                                    </button>
                                </template>
                                <template v-else>
                                    <h4 class="text-xs font-bold text-gray-800 truncate min-w-0">{{ selectedConv.customer_name || selectedConv.wa_phone }}</h4>
                                    <button
                                        type="button"
                                        @click="startRename"
                                        class="w-5 h-5 inline-flex items-center justify-center rounded text-gray-400 hover:text-gray-700 hover:bg-gray-200/70 cursor-pointer shrink-0"
                                        title="Editar nombre del contacto"
                                    >
                                        <i class="fas fa-pen text-[9px]"></i>
                                    </button>
                                    <span :class="['px-1.5 py-0 rounded-full text-[9px] font-bold border inline-flex items-center gap-1 shrink-0 whitespace-nowrap', convBadge(selectedConv).classes]">
                                        <i v-if="selectedConv.humanRequested || selectedConv.human_requested_at" class="fas fa-headset text-[8.5px]"></i>
                                        {{ convBadge(selectedConv).text }}
                                    </span>
                                    <span
                                        v-if="selectedConv.isSimulated || selectedConv.is_simulated"
                                        class="px-1.5 py-0 rounded-full text-[9px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 shrink-0 whitespace-nowrap"
                                    >
                                        Sim
                                    </span>
                                </template>
                            </div>

                            <div class="crm-thread-actions">
                                <button
                                    type="button"
                                    @click="toggleAiMute"
                                    :disabled="isUpdatingMode"
                                    :class="[
                                        'px-2 py-1 rounded-lg border text-[10px] font-bold cursor-pointer whitespace-nowrap inline-flex items-center gap-1 transition-colors',
                                        (selectedConv.aiMuted || selectedConv.ai_muted)
                                            ? 'border-gray-900 bg-gray-900 text-white hover:bg-gray-800'
                                            : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-100'
                                    ]"
                                    :style="(selectedConv.aiMuted || selectedConv.ai_muted) ? { backgroundColor: '#111827', borderColor: '#111827', color: '#ffffff' } : undefined"
                                    :title="(selectedConv.aiMuted || selectedConv.ai_muted) ? 'Activar respuestas IA para este contacto' : 'Silenciar IA para este contacto (siguen llegando notificaciones)'"
                                >
                                    <i :class="['fas text-[9.5px]', (selectedConv.aiMuted || selectedConv.ai_muted) ? 'fa-volume-up' : 'fa-comment-slash']"></i>
                                    <span class="hidden sm:inline">{{ (selectedConv.aiMuted || selectedConv.ai_muted) ? 'Quitar silencio' : 'Silenciar IA' }}</span>
                                </button>
                                <button
                                    v-if="selectedConv.optedOut || selectedConv.opted_out"
                                    type="button"
                                    @click="changeMode('bot', true)"
                                    :disabled="isUpdatingMode"
                                    class="px-2 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[10px] font-bold cursor-pointer whitespace-nowrap"
                                    title="Quitar Opt-Out"
                                >
                                    <i class="fas fa-undo mr-1"></i>Reactivar
                                </button>
                                <button
                                    v-else-if="selectedConv.status !== 'human' || selectedConv.humanRequested || selectedConv.human_requested_at"
                                    type="button"
                                    @click="changeMode('human')"
                                    :disabled="isUpdatingMode"
                                    class="px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-bold cursor-pointer whitespace-nowrap"
                                    title="Tomar control humano"
                                >
                                    <i class="fas fa-headset mr-1"></i>Tomar
                                </button>
                                <button
                                    v-if="selectedConv.status === 'human'"
                                    type="button"
                                    @click="changeMode('bot')"
                                    :disabled="isUpdatingMode"
                                    class="px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold cursor-pointer whitespace-nowrap"
                                    title="Reactivar Bot IA"
                                >
                                    <i class="fas fa-robot mr-1"></i>Bot IA
                                </button>
                                <button
                                    v-if="selectedConv.status !== 'closed'"
                                    type="button"
                                    @click="changeMode('closed')"
                                    :disabled="isUpdatingMode"
                                    class="w-6 h-6 rounded-lg border border-gray-200 bg-white hover:bg-gray-100 text-gray-600 inline-flex items-center justify-center cursor-pointer shrink-0"
                                    title="Finalizar / cerrar estado de la conversación"
                                >
                                    <i class="fas fa-check text-[10px]"></i>
                                </button>
                                <button
                                    v-if="isAdmin && messages.length > 0"
                                    type="button"
                                    @click="toggleSelectionMode"
                                    :class="[
                                        'w-6 h-6 rounded-lg border inline-flex items-center justify-center cursor-pointer transition-colors shrink-0',
                                        selectionMode
                                            ? 'border-gray-900 bg-gray-900 text-white'
                                            : 'border-gray-200 bg-white hover:bg-gray-100 text-gray-600'
                                    ]"
                                    :title="selectionMode ? 'Salir de selección' : 'Seleccionar mensajes para eliminar'"
                                >
                                    <i :class="['fas text-[10px]', selectionMode ? 'fa-ban' : 'fa-check-square']"></i>
                                </button>
                                <button
                                    v-if="isAdmin && messages.length > 0 && !selectionMode"
                                    type="button"
                                    @click="confirmClearConversation"
                                    :disabled="isDeletingMessages"
                                    class="w-6 h-6 rounded-lg border border-amber-200 bg-white hover:bg-amber-50 text-amber-700 inline-flex items-center justify-center cursor-pointer disabled:opacity-50 shrink-0"
                                    title="Vaciar historial de mensajes"
                                >
                                    <i class="fas fa-broom text-[10px]"></i>
                                </button>
                                <button
                                    v-if="isAdmin && (selectedConv.isSimulated || selectedConv.is_simulated)"
                                    type="button"
                                    @click="deleteSimulatedChat"
                                    class="w-6 h-6 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-red-600 inline-flex items-center justify-center cursor-pointer shrink-0"
                                    title="Eliminar chat simulado"
                                >
                                    <i class="fas fa-trash-alt text-[10px]"></i>
                                </button>
                                <button
                                    type="button"
                                    @click="closeConversationPanel"
                                    class="w-6 h-6 rounded-lg border border-gray-200 bg-white hover:bg-gray-100 text-gray-600 hover:text-gray-900 inline-flex items-center justify-center cursor-pointer transition-colors shrink-0"
                                    title="Cerrar panel de conversación"
                                >
                                    <i class="fas fa-times text-[10px]"></i>
                                </button>
                            </div>
                        </div>

                        <div class="crm-thread-meta text-[10px] text-gray-500">
                            <span class="font-mono shrink-0">{{ selectedConv.wa_phone }}</span>
                            <template v-if="selectedCustomer">
                                <span>·</span>
                                <span class="shrink-0">
                                    <i class="fas fa-shopping-bag text-gray-400 mr-0.5"></i>
                                    {{ selectedCustomer.total_orders || 0 }} ped. ({{ formatCop(selectedCustomer.total_spent) }})
                                </span>
                                <span v-if="selectedCustomer.address" class="truncate min-w-0">· {{ selectedCustomer.address }}</span>
                            </template>
                            <span v-if="recentOrders[0]" class="px-1.5 py-0 rounded bg-white border border-gray-200 font-semibold text-gray-700 shrink-0 whitespace-nowrap ml-auto">
                                #{{ recentOrders[0].id }}: {{ recentOrders[0].status }}
                            </span>
                        </div>
                    </div>

                    <!-- Barra de acciones en modo selección (solo Admin) -->
                    <div
                        v-if="isAdmin && selectionMode"
                        class="px-3 py-1.5 bg-red-50/90 border-b border-red-200 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                    >
                        <div class="flex items-center gap-2 font-bold text-red-900">
                            <span>{{ selectedMessageIds.length }} seleccionado(s)</span>
                            <button
                                type="button"
                                @click="toggleSelectAllMessages"
                                class="px-2 py-0.5 rounded-md bg-white border border-red-200 text-red-700 hover:bg-red-100 text-[10.5px] font-bold cursor-pointer"
                            >
                                {{ selectedMessageIds.length === messages.length ? 'Desmarcar todos' : 'Seleccionar todos' }}
                            </button>
                        </div>
                        <button
                            type="button"
                            @click="confirmDeleteSelectedMessages"
                            :disabled="selectedMessageIds.length === 0 || isDeletingMessages"
                            class="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[10.5px] font-bold cursor-pointer disabled:opacity-40 flex items-center gap-1"
                        >
                            <i class="fas fa-trash-alt"></i>
                            <span>Eliminar ({{ selectedMessageIds.length }})</span>
                        </button>
                    </div>

                    <!-- Messages Thread -->
                    <div ref="threadEl" class="flex-1 overflow-y-auto px-3 pb-2.5 pt-3.5 space-y-2.5 bg-slate-50">
                        <div v-if="isLoadingThread" class="text-center py-6 text-xs text-gray-400">
                            <i class="fas fa-spinner fa-spin mr-1"></i>Cargando mensajes...
                        </div>
                        <div v-else-if="messagesHasMore" class="text-center pb-1">
                            <button
                                type="button"
                                @click="loadOlderMessages"
                                :disabled="isLoadingOlderMessages"
                                class="px-3 py-1 rounded-full bg-white border border-gray-200 hover:bg-gray-100 text-[10.5px] font-bold text-gray-600 shadow-xs cursor-pointer disabled:opacity-50"
                            >
                                <i :class="['fas mr-1', isLoadingOlderMessages ? 'fa-spinner fa-spin' : 'fa-history']"></i>
                                {{ isLoadingOlderMessages ? 'Cargando...' : 'Cargar mensajes anteriores' }}
                            </button>
                        </div>

                        <div
                            v-for="msg in messages"
                            :key="msg.id"
                            @click="selectionMode && toggleMessageSelection(msg.id)"
                            :class="[
                                'flex items-start gap-2',
                                msg.direction === 'inbound' ? 'justify-start' : 'justify-end',
                                msg.direction === 'outbound' && msg.sender_type === 'bot' && uiStore.hasFeature('aiCrmBot') ? 'mt-1.5' : '',
                                selectionMode ? 'cursor-pointer rounded-xl px-1 py-0.5 hover:bg-red-50/50 transition-colors' : ''
                            ]"
                        >
                            <input
                                v-if="selectionMode && msg.direction === 'inbound'"
                                type="checkbox"
                                :checked="selectedMessageIds.includes(msg.id)"
                                @click.stop="toggleMessageSelection(msg.id)"
                                class="mt-2 h-3.5 w-3.5 accent-red-600 rounded cursor-pointer shrink-0"
                            />
                            <div
                                :class="[
                                    'relative max-w-[78%] sm:max-w-[66%] rounded-xl px-2.5 py-1.5 text-[12px] shadow-xs transition-all',
                                    msg.direction === 'inbound'
                                        ? 'bg-white text-gray-800 border border-gray-200 rounded-tl-xs'
                                        : msg.sender_type === 'bot'
                                            ? 'bg-emerald-700 text-white rounded-tr-xs'
                                            : 'bg-gray-900 text-white rounded-tr-xs',
                                    msg.direction === 'outbound' && msg.sender_type === 'bot' && uiStore.hasFeature('aiCrmBot') ? 'crm-bot-bubble' : '',
                                    selectionMode && selectedMessageIds.includes(msg.id) ? 'ring-2 ring-red-500 ring-offset-1' : ''
                                ]"
                            >
                                <!-- Insignia flotante semitransparente en el borde superior para respuestas de IA -->
                                <span
                                    v-if="msg.direction === 'outbound' && msg.sender_type === 'bot' && uiStore.hasFeature('aiCrmBot')"
                                    title="Respuesta generada por Asistente IA"
                                    class="crm-ai-edge-pill"
                                >
                                    <svg style="width: 10px; height: 10px; flex-shrink: 0;" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                        <path d="M12 2l2.1 6.3L20.4 10l-6.3 1.7L12 18l-2.1-6.3L3.6 10l6.3-1.7L12 2zm7 13l1.1 3.1L23 19.2l-2.9 1.1L19 23.4l-1.1-3.1L15 19.2l2.9-1.1L19 15z" />
                                    </svg>
                                    <span>IA</span>
                                </span>

                                <div v-if="msg.direction === 'outbound' && (msg.sender_type !== 'bot' || msg.message_type === 'template' || !uiStore.hasFeature('aiCrmBot'))" class="flex items-center justify-between gap-2 mb-0.5 opacity-80 text-[9.5px] font-bold">
                                    <span>
                                        <i :class="['fas mr-1', msg.sender_type === 'bot' ? 'fa-robot' : 'fa-user-tie']"></i>
                                        {{ msg.sender_type === 'bot' ? 'Asistente IA' : 'Asesor Humano' }}
                                        <span v-if="msg.message_type === 'template'"> · Plantilla</span>
                                    </span>
                                </div>

                                <div v-if="msg.media_url && msg.message_type === 'audio'" class="mb-1.5">
                                    <audio :src="msg.media_url" controls preload="metadata" class="w-56 max-w-full h-8"></audio>
                                </div>
                                <a v-else-if="msg.media_url" :href="msg.media_url" target="_blank" rel="noopener noreferrer" @click="selectionMode && $event.preventDefault()" class="block mb-1.5">
                                    <img :src="msg.media_url" alt="Comprobante adjunto" class="max-h-40 rounded-lg border border-black/10 object-cover" />
                                </a>
                                <p class="whitespace-pre-wrap leading-snug">{{ msg.content }}</p>

                                <p v-if="msg.error_message" class="mt-1 text-[9.5px] text-red-200 bg-red-900/40 px-1.5 py-0.5 rounded">
                                    <i class="fas fa-exclamation-triangle mr-1"></i>{{ msg.error_message }}
                                </p>

                                <div class="flex items-center justify-end gap-1 mt-0.5 text-[9.5px] opacity-75">
                                    <span>{{ formatDateTime(msg.created_at) }}</span>
                                    <i v-if="msg.direction === 'outbound'" :class="msgStatusIcon(msg.status)"></i>
                                </div>
                            </div>
                            <input
                                v-if="selectionMode && msg.direction !== 'inbound'"
                                type="checkbox"
                                :checked="selectedMessageIds.includes(msg.id)"
                                @click.stop="toggleMessageSelection(msg.id)"
                                class="mt-2 h-3.5 w-3.5 accent-red-600 rounded cursor-pointer shrink-0"
                            />
                        </div>
                    </div>

                    <!-- Composer Footer (With Simulated Mode, 24h Meta Window & Opt-Out Guards) -->
                    <div class="px-3 py-2 border-t border-gray-100 bg-white space-y-2">
                        <div v-if="(selectedConv.optedOut || selectedConv.opted_out) && !(selectedConv.isSimulated && simComposerRole === 'customer')" class="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 flex items-center justify-between gap-2">
                            <span>
                                <i class="fas fa-ban mr-1.5"></i>
                                Este cliente solicitó darse de baja (Opt-Out). El envío está bloqueado para evitar reportes de spam.
                            </span>
                        </div>

                        <template v-else-if="selectedConv.isSimulated || selectedConv.is_simulated">
                            <div class="flex flex-wrap items-center justify-between gap-2 bg-indigo-50/70 border border-indigo-100 px-3 py-2 rounded-xl">
                                <div class="flex flex-wrap items-center gap-1.5">
                                    <button
                                        type="button"
                                        @click="simComposerRole = 'customer'"
                                        :class="[
                                            'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer',
                                            simComposerRole === 'customer'
                                                ? 'bg-indigo-600 text-white shadow-xs'
                                                : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
                                        ]"
                                    >
                                        <i class="fas fa-user mr-1"></i>Escribir como Cliente (Probar IA)
                                    </button>
                                    <button
                                        type="button"
                                        @click="simComposerRole = 'human'"
                                        :class="[
                                            'px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer',
                                            simComposerRole === 'human'
                                                ? 'bg-gray-900 text-white shadow-xs'
                                                : 'bg-white text-gray-600 border border-gray-200 hover:bg-gray-50'
                                        ]"
                                    >
                                        <i class="fas fa-user-tie mr-1"></i>Responder como Asesor (Local)
                                    </button>
                                </div>
                                <span v-if="simComposerRole === 'customer' && selectedConv.status === 'human'" class="text-[10px] font-semibold text-amber-700">
                                    Bot en pausa humana · Reactiva el Bot IA arriba si quieres que responda.
                                </span>
                            </div>

                            <div class="flex items-center gap-2">
                                <input
                                    v-model="draftMessage"
                                    @keyup.enter="sendTextMessage"
                                    type="text"
                                    :placeholder="simComposerRole === 'customer' ? 'Escribe aquí como si fueras el cliente para probar la IA...' : 'Escribe una respuesta simulada como asesor humano...'"
                                    class="flex-1 px-3.5 py-2.5 rounded-xl border border-gray-200 text-xs focus:outline-none focus:ring-2 focus:ring-gray-900/10"
                                />
                                <button
                                    type="button"
                                    @click="sendTextMessage"
                                    :disabled="isSending || !draftMessage.trim()"
                                    class="btn-system-primary px-4 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                >
                                    <i :class="['fas', isSending ? 'fa-spinner fa-spin' : 'fa-paper-plane']"></i>
                                    {{ isSending ? 'Generando...' : (simComposerRole === 'customer' ? 'Simular Cliente' : 'Enviar Local') }}
                                </button>
                            </div>
                        </template>

                        <template v-else-if="!selectedConv.within24h || useTemplateComposer">
                            <div class="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex flex-wrap items-center justify-between gap-2">
                                <span>
                                    <i class="fas fa-clock mr-1"></i>
                                    {{ selectedConv.within24h ? 'Envío manual de Plantilla Aprobada Meta.' : 'Ventana de 24h cerrada. Solo puedes contactar usando una Plantilla Meta aprobada.' }}
                                </span>
                                <button
                                    v-if="selectedConv.within24h"
                                    type="button"
                                    @click="useTemplateComposer = false"
                                    class="font-bold underline cursor-pointer"
                                >
                                    Volver a mensaje libre
                                </button>
                            </div>

                            <div v-if="approvedTemplates.length === 0" class="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-dashed border-gray-300 text-xs text-gray-500">
                                <span>No hay plantillas aprobadas sincronizadas.</span>
                                <button
                                    type="button"
                                    @click="emit('open-templates')"
                                    class="font-bold text-indigo-600 hover:underline cursor-pointer"
                                >
                                    Ir a Plantillas Meta
                                </button>
                            </div>

                            <div v-else class="space-y-2">
                                <div class="flex flex-col sm:flex-row gap-2">
                                    <select
                                        v-model="selectedTemplateKey"
                                        class="flex-1 px-3 py-2 rounded-xl border border-gray-200 text-xs bg-white"
                                    >
                                        <option value="">Selecciona plantilla...</option>
                                        <option
                                            v-for="tpl in approvedTemplates"
                                            :key="`${tpl.name}::${tpl.language}`"
                                            :value="`${tpl.name}::${tpl.language}`"
                                        >
                                            {{ tpl.name }} ({{ tpl.language }})
                                        </option>
                                    </select>
                                    <button
                                        type="button"
                                        @click="sendTemplateMessage"
                                        :disabled="isSending || !selectedTemplateKey"
                                        class="btn-system-primary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 shrink-0"
                                    >
                                        {{ isSending ? 'Enviando...' : 'Enviar Plantilla' }}
                                    </button>
                                </div>

                                <div v-if="selectedTemplate" class="p-2.5 rounded-xl bg-gray-50 border border-gray-200/80 space-y-2">
                                    <p v-if="selectedTemplatePreview" class="text-[11px] text-gray-700 whitespace-pre-wrap leading-snug">
                                        <span class="font-bold text-gray-500 mr-1">Vista previa:</span>{{ selectedTemplatePreview }}
                                    </p>
                                    <div v-if="selectedTemplateVarCount > 0" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                                        <input
                                            v-for="n in selectedTemplateVarCount"
                                            :key="`tpl-var-${n}`"
                                            v-model="templateParams[n - 1]"
                                            type="text"
                                            :placeholder="`Variable {{${n}}}`"
                                            class="px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-xs"
                                        />
                                    </div>
                                </div>
                            </div>
                        </template>

                        <template v-else>
                            <div class="flex items-center gap-2">
                                <input
                                    v-model="draftMessage"
                                    @keyup.enter="sendTextMessage"
                                    type="text"
                                    placeholder="Escribe una respuesta como asesor (pausará el Bot IA automáticamente)..."
                                    class="flex-1 px-3.5 py-2.5 rounded-xl border border-gray-200 text-xs focus:outline-none focus:ring-2 focus:ring-gray-900/10"
                                />
                                <button
                                    v-if="uiStore.hasFeature('aiCrmTemplates')"
                                    type="button"
                                    @click="useTemplateComposer = true"
                                    class="px-3 py-2.5 rounded-xl border border-gray-200 hover:bg-gray-50 text-gray-600 text-xs font-bold cursor-pointer"
                                    title="Enviar plantilla Meta"
                                >
                                    <i class="fas fa-file-signature"></i>
                                </button>
                                <button
                                    type="button"
                                    @click="sendTextMessage"
                                    :disabled="isSending || !draftMessage.trim()"
                                    class="btn-system-primary px-4 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-50"
                                >
                                    <i :class="['fas', isSending ? 'fa-spinner fa-spin' : 'fa-paper-plane']"></i>
                                    Enviar
                                </button>
                            </div>
                        </template>
                    </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.crm-bot-bubble {
    position: relative;
    margin-top: 8px;
    padding-top: 12px;
}

.crm-ai-edge-pill {
    position: absolute;
    top: -9px;
    left: 10px;
    z-index: 10;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 7px;
    border-radius: 9999px;
    background: rgba(6, 78, 59, 0.78);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    border: 1px solid rgba(255, 255, 255, 0.35);
    color: rgba(255, 255, 255, 0.96);
    font-size: 9px;
    font-weight: 800;
    line-height: 1.2;
    letter-spacing: 0.04em;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.14);
    pointer-events: none;
    user-select: none;
}

.crm-split-shell {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 540px;
    min-height: 440px;
}

.crm-split-shell.is-popout {
    height: calc(100vh - 7.5rem);
}

.crm-capsules-pane {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
}

.crm-capsules-pane.is-split {
    display: none;
}

.crm-thread-pane {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    overflow: hidden;
    min-width: 0;
}

.crm-thread-header {
    padding: 0.45rem 0.7rem;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
}

.crm-thread-header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-width: 0;
}

.crm-thread-identity {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    flex: 1 1 auto;
}

.crm-thread-actions {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex: 0 0 auto;
}

.crm-thread-meta {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
}

.crm-back-mobile {
    display: inline-flex;
}

.crm-capsules-grid {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(2, minmax(0, 1fr));
}

@media (min-width: 640px) {
    .crm-capsules-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}

@media (min-width: 768px) {
    .crm-capsules-grid {
        grid-template-columns: repeat(4, minmax(0, 1fr));
    }
}

@media (min-width: 1024px) {
    .crm-split-shell {
        flex-direction: row;
    }

    .crm-capsules-pane.is-split {
        display: flex;
        width: 50%;
        flex: 0 0 50%;
        border-right: 1px solid #e5e7eb;
    }

    .crm-thread-pane {
        width: 50%;
        flex: 0 0 50%;
    }

    .crm-back-mobile {
        display: none;
    }

    .crm-capsules-grid {
        grid-template-columns: repeat(5, minmax(0, 1fr));
    }

    .crm-capsules-grid.is-split {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }
}

@media (min-width: 1280px) {
    .crm-capsules-grid {
        grid-template-columns: repeat(6, minmax(0, 1fr));
    }

    .crm-capsules-grid.is-split {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }
}
</style>
