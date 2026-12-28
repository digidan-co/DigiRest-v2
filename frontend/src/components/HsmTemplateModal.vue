<script setup>
import { ref, computed, watch } from 'vue';
import { ApiClient } from '@/legacy/services/api-client.js';

const props = defineProps({
    open: { type: Boolean, default: false },
    template: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved']);

const isEdit = computed(() => Boolean(props.template && (props.template.meta_template_id || props.template.metaTemplateId)));
const metaId = computed(() => String(props.template?.meta_template_id || props.template?.metaTemplateId || ''));

const name = ref('');
const category = ref('UTILITY');
const language = ref('es_CO');
const headerText = ref('');
const headerExample = ref('');
const bodyText = ref('');
const bodyExamples = ref([]);
const footerText = ref('');
const saving = ref(false);
const errorMsg = ref('');

function parseComponents(raw) {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch {}
    }
    return [];
}

function syncBodyExamples(seed) {
    const count = detectedBodyVars.value.length;
    const source = seed || bodyExamples.value;
    bodyExamples.value = Array.from({ length: count }, (_, i) => source[i] ?? '');
}

const detectedHeaderVars = computed(() => [...headerText.value.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])));
const detectedBodyVars = computed(() => {
    const nums = [...bodyText.value.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
    return [...new Set(nums)].sort((a, b) => a - b);
});

function hydrateFromProps() {
    errorMsg.value = '';
    const tpl = props.template;
    if (!tpl) {
        name.value = '';
        category.value = 'UTILITY';
        language.value = 'es_CO';
        headerText.value = '';
        headerExample.value = '';
        bodyText.value = '';
        bodyExamples.value = [];
        footerText.value = '';
        return;
    }
    name.value = String(tpl.name || '');
    category.value = String(tpl.category || 'UTILITY').toUpperCase();
    language.value = String(tpl.language || 'es_CO');
    const comps = parseComponents(tpl.components_json ?? tpl.componentsJson);
    const h = comps.find((c) => c?.type === 'HEADER' && c?.format === 'TEXT');
    const b = comps.find((c) => c?.type === 'BODY');
    const f = comps.find((c) => c?.type === 'FOOTER');
    headerText.value = String(h?.text || '');
    headerExample.value = String(h?.example?.header_text?.[0] || '');
    bodyText.value = String(b?.text || tpl.body_text || tpl.bodyText || '');
    const exArr = Array.isArray(b?.example?.body_text?.[0]) ? b.example.body_text[0] : [];
    footerText.value = String(f?.text || '');
    syncBodyExamples(exArr.map((x) => String(x || '')));
}

watch(() => props.open, (v) => { if (v) hydrateFromProps(); });
watch(detectedBodyVars, () => syncBodyExamples());

function insertNextVar() {
    const nextNum = detectedBodyVars.value.length + 1;
    bodyText.value = `${bodyText.value}${bodyText.value && !bodyText.value.endsWith(' ') ? ' ' : ''}{{${nextNum}}}`;
}

function normalizeNameInput() {
    name.value = name.value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').slice(0, 512);
}

const validationIssue = computed(() => {
    if (!isEdit.value) {
        if (!name.value.trim()) return 'Escribe un nombre técnico para la plantilla.';
        if (!/^[a-z0-9_]{1,512}$/.test(name.value.trim())) return 'El nombre solo admite minúsculas, números y guión bajo (_).';
    }
    if (headerText.value.length > 60) return 'El encabezado supera los 60 caracteres.';
    if (detectedHeaderVars.value.length > 1 || (detectedHeaderVars.value.length === 1 && detectedHeaderVars.value[0] !== 1)) return 'El encabezado admite máximo una variable: {{1}}.';
    if (detectedHeaderVars.value.length === 1 && !headerExample.value.trim()) return 'Falta el ejemplo para {{1}} en el encabezado.';
    const b = bodyText.value.trim();
    if (!b) return 'El cuerpo del mensaje es obligatorio.';
    if (b.length > 1024) return 'El cuerpo supera los 1024 caracteres.';
    if (/^\{\{\s*\d+\s*\}\}/.test(b) || /\{\{\s*\d+\s*\}\}\s*[.!?]?$/.test(b)) return 'Meta no permite que el cuerpo inicie o termine directamente con una variable {{n}}.';
    if (/\}\}\s*\{\{/.test(b)) return 'No pongas dos variables pegadas; separa con texto entre ellas.';
    for (let i = 0; i < detectedBodyVars.value.length; i++) {
        if (detectedBodyVars.value[i] !== i + 1) return `Las variables deben ser secuenciales empezando en {{1}} (falta {{${i + 1}}}).`;
        if (!String(bodyExamples.value[i] || '').trim()) return `Indica un ejemplo real para {{${i + 1}}}.`;
    }
    if (footerText.value.length > 60) return 'El pie de página supera los 60 caracteres.';
    if (/\{\{/.test(footerText.value)) return 'El pie de página no permite variables {{n}}.';
    return '';
});

const previewHeader = computed(() => (!headerText.value.trim() ? '' : headerText.value.replace(/\{\{\s*1\s*\}\}/g, headerExample.value.trim() || '{{1}}')));
const previewBody = computed(() => {
    if (!bodyText.value.trim()) return 'Tu mensaje aparecerá aquí en tiempo real...';
    return bodyText.value.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => String(bodyExamples.value[Number(n) - 1] || '').trim() || `{{${n}}}`);
});

async function submit() {
    if (validationIssue.value) { errorMsg.value = validationIssue.value; return; }
    saving.value = true;
    errorMsg.value = '';
    try {
        const payload = {
            name: name.value.trim(),
            category: category.value,
            language: language.value,
            headerText: headerText.value.trim(),
            headerExample: headerExample.value.trim(),
            bodyText: bodyText.value.trim(),
            bodyExamples: bodyExamples.value.map((x) => x.trim()),
            footerText: footerText.value.trim(),
        };
        const res = isEdit.value
            ? await ApiClient.patch(`/ai-crm/templates/${encodeURIComponent(metaId.value)}`, payload)
            : await ApiClient.post('/ai-crm/templates', payload);
        emit('saved', res?.data, isEdit.value ? 'edit' : 'create');
        emit('close');
    } catch (err) {
        errorMsg.value = err?.message || 'No se pudo guardar la plantilla en Meta.';
    } finally {
        saving.value = false;
    }
}
</script>

<template>
    <Teleport to="body">
        <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 backdrop-blur-[1px]" @click.self="emit('close')">
            <div class="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-xl">
                <div class="flex items-center justify-between border-b border-gray-200 bg-gray-50 px-5 py-3">
                    <div>
                        <h3 class="text-sm font-bold text-gray-900">{{ isEdit ? `Editar plantilla: ${name}` : 'Nueva plantilla HSM personalizada' }}</h3>
                        <p class="text-[11px] text-gray-500">Se envía directamente a revisión oficial de Meta WhatsApp Business API.</p>
                    </div>
                    <button type="button" class="rounded-lg px-2 py-1 text-gray-400 hover:bg-gray-200 hover:text-gray-700 cursor-pointer" @click="emit('close')">
                        <i class="fas fa-times"></i>
                    </button>
                </div>

                <div class="grid flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 lg:grid-cols-5">
                    <div class="space-y-3 lg:col-span-3">
                        <div v-if="isEdit" class="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800">
                            <i class="fas fa-triangle-exclamation mr-1"></i>
                            Meta bloquea nombre, categoría e idioma al editar. Máx. 1 edición cada 24h (10/30 días); pasa a <b>PENDING</b> mientras se revisa.
                        </div>
                        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                            <div>
                                <label class="block text-[11px] font-bold text-gray-700 mb-1">Nombre técnico *</label>
                                <input v-model="name" :disabled="isEdit" type="text" placeholder="estado_domicilio" class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs font-mono disabled:bg-gray-100" @blur="normalizeNameInput" />
                                <p class="mt-0.5 text-[10px] text-gray-400">Minúsculas, números y _</p>
                            </div>
                            <div>
                                <label class="block text-[11px] font-bold text-gray-700 mb-1">Categoría *</label>
                                <select v-model="category" :disabled="isEdit" class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs disabled:bg-gray-100">
                                    <option value="UTILITY">UTILITY (Recomendada)</option>
                                    <option value="MARKETING">MARKETING</option>
                                    <option value="AUTHENTICATION">AUTHENTICATION</option>
                                </select>
                            </div>
                            <div>
                                <label class="block text-[11px] font-bold text-gray-700 mb-1">Idioma *</label>
                                <select v-model="language" :disabled="isEdit" class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs disabled:bg-gray-100">
                                    <option value="es_CO">es_CO (Colombia)</option>
                                    <option value="es">es (Español)</option>
                                    <option value="es_MX">es_MX (México)</option>
                                    <option value="es_ES">es_ES (España)</option>
                                    <option value="en_US">en_US (English)</option>
                                </select>
                            </div>
                        </div>
                        <div>
                            <div class="flex justify-between text-[11px] font-bold text-gray-700 mb-1"><span>Encabezado opcional</span><span class="font-normal text-gray-400">{{ headerText.length }}/60</span></div>
                            <input v-model="headerText" type="text" maxlength="60" placeholder="Ej: Actualización de tu pedido" class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs" />
                            <input v-if="detectedHeaderVars.length === 1" v-model="headerExample" type="text" maxlength="60" placeholder="Ejemplo real para {{1}} *" class="mt-1.5 w-full rounded-xl border border-gray-200 px-3 py-2 text-xs" />
                        </div>
                        <div>
                            <div class="mb-1 flex items-center justify-between gap-2">
                                <label class="text-[11px] font-bold text-gray-700">Cuerpo del mensaje * <span class="font-normal text-gray-400">({{ bodyText.length }}/1024)</span></label>
                                <button type="button" class="rounded-lg border border-gray-200 bg-gray-50 px-2 py-0.5 text-[10px] font-bold text-gray-700 hover:bg-gray-100 cursor-pointer" @click="insertNextVar">
                                    <i class="fas fa-plus mr-0.5"></i> Variable &#123;&#123;{{ detectedBodyVars.length + 1 }}&#125;&#125;
                                </button>
                            </div>
                            <textarea v-model="bodyText" rows="5" maxlength="1024" placeholder="Hola {{1}}, tu pedido #{{2}} ahora está en estado: {{3}}. Gracias por tu compra." class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs leading-relaxed"></textarea>
                            <p class="mt-0.5 text-[10px] text-gray-400">No inicies ni termines directamente con &#123;&#123;1&#125;&#125;. Usa UTILITY para avisos informativos.</p>
                        </div>
                        <div v-if="detectedBodyVars.length > 0" class="space-y-1.5 rounded-xl border border-gray-200 bg-gray-50/70 p-3">
                            <div class="text-[11px] font-bold text-gray-700"><i class="fas fa-sparkles mr-1 text-emerald-600"></i>Ejemplos obligatorios para Meta</div>
                            <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                <div v-for="(vNum, idx) in detectedBodyVars" :key="vNum">
                                    <label class="text-[10px] font-semibold text-gray-500">Ejemplo para &#123;&#123;{{ vNum }}&#125;&#125; *</label>
                                    <input v-model="bodyExamples[idx]" type="text" maxlength="120" class="mt-0.5 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs" :placeholder="`Ej: dato ${vNum}`" />
                                </div>
                            </div>
                        </div>
                        <div>
                            <div class="flex justify-between text-[11px] font-bold text-gray-700 mb-1"><span>Pie de página opcional (sin variables)</span><span class="font-normal text-gray-400">{{ footerText.length }}/60</span></div>
                            <input v-model="footerText" type="text" maxlength="60" placeholder="Ej: Gracias por tu preferencia" class="w-full rounded-xl border border-gray-200 px-3 py-2 text-xs" />
                        </div>
                        <div v-if="errorMsg" class="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">{{ errorMsg }}</div>
                        <div v-else-if="validationIssue" class="rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">{{ validationIssue }}</div>
                        <div v-else class="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[11px] text-emerald-700"><i class="fas fa-check-circle mr-1"></i>Cumple las validaciones básicas de formato de Meta.</div>
                    </div>

                    <div class="space-y-3 lg:col-span-2">
                        <div class="rounded-xl border border-emerald-200/70 bg-[#efeae2] p-3">
                            <div class="mb-2 text-[10px] font-bold uppercase tracking-wide text-gray-600">Vista previa en WhatsApp</div>
                            <div class="max-w-[95%] rounded-lg rounded-tl-none bg-white px-3 py-2 text-xs shadow-sm">
                                <div v-if="previewHeader" class="mb-1 font-bold text-gray-900">{{ previewHeader }}</div>
                                <div class="whitespace-pre-wrap leading-relaxed text-gray-800">{{ previewBody }}</div>
                                <div v-if="footerText.trim()" class="mt-1.5 text-[10px] text-gray-400">{{ footerText.trim() }}</div>
                                <div class="mt-1 text-right text-[9px] text-gray-400">10:30 a. m.</div>
                            </div>
                        </div>
                        <div class="space-y-1.5 rounded-xl border border-gray-200 bg-gray-50 p-3 text-[11px] text-gray-600">
                            <div class="font-bold text-gray-800">Reglas y consejos Meta</div>
                            <ul class="list-disc space-y-1 pl-4 text-[10px] leading-relaxed">
                                <li>Usa <b>UTILITY</b> para estados de pedido, reservas o seguimiento.</li>
                                <li>Para promociones o descuentos debes elegir <b>MARKETING</b>.</li>
                                <li>Las variables deben ir en orden: <code>&#123;&#123;1&#125;&#125;</code>, <code>&#123;&#123;2&#125;&#125;</code>...</li>
                                <li>Cada variable necesita un ejemplo realista para revisión de Meta.</li>
                            </ul>
                        </div>
                    </div>
                </div>

                <div class="flex items-center justify-end gap-2 border-t border-gray-200 bg-gray-50 px-5 py-3">
                    <button type="button" class="rounded-xl border border-gray-200 bg-white px-3 py-2 text-xs font-bold text-gray-700 hover:bg-gray-100 cursor-pointer" @click="emit('close')">Cancelar</button>
                    <button type="button" :disabled="saving || Boolean(validationIssue)" class="btn-system-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer" @click="submit">
                        {{ saving ? 'Enviando a Meta...' : isEdit ? 'Guardar cambios en Meta' : 'Enviar plantilla a Meta' }}
                    </button>
                </div>
            </div>
        </div>
    </Teleport>
</template>
