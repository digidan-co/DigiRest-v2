<script setup>
import { ref, onMounted } from 'vue';
import { ApiClient } from '@/legacy/services/api-client.js';
import { toast } from '@/legacy/components/ui.js';

const loading = ref(false);
const saving = ref(false);
const testing = ref(false);
const testingImap = ref(false);
const testTo = ref('');

const form = ref({
    enabled: false,
    provider: 'smtp',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: '',
    smtpPass: '',
    hasSmtpPass: false,
    resendApiKey: '',
    hasResendApiKey: false,
    fromName: 'DigiRest',
    fromEmail: '',
    replyTo: '',
    imapEnabled: false,
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    imapUseSmtpCreds: true,
    imapUser: '',
    imapPass: '',
    hasImapPass: false,
    imapAllowedSenders: 'bancolombia.com.co,notificacionesbancolombia.com,nequi.com.co,nequi.com,daviplata.com,davivienda.com,bancodebogota.com.co,bbva.com.co,scotiabankcolpatria.com,bancoagrario.gov.co,bre-b.com.co',
    imapLookbackHours: 72,
});

async function load() {
    loading.value = true;
    try {
        const res = await ApiClient.get('/email');
        const d = res?.data || {};
        form.value = {
            enabled: Boolean(d.enabled),
            provider: d.provider === 'resend' ? 'resend' : 'smtp',
            smtpHost: d.smtpHost || 'smtp.gmail.com',
            smtpPort: Number(d.smtpPort) || 465,
            smtpSecure: d.smtpSecure !== false,
            smtpUser: d.smtpUser || '',
            smtpPass: d.hasSmtpPass ? '••••••••' : '',
            hasSmtpPass: Boolean(d.hasSmtpPass),
            resendApiKey: d.hasResendApiKey ? '••••••••' : '',
            hasResendApiKey: Boolean(d.hasResendApiKey),
            fromName: d.fromName || 'DigiRest',
            fromEmail: d.fromEmail || '',
            replyTo: d.replyTo || '',
            imapEnabled: Boolean(d.imapEnabled),
            imapHost: d.imapHost || 'imap.gmail.com',
            imapPort: Number(d.imapPort) || 993,
            imapSecure: d.imapSecure !== false,
            imapUseSmtpCreds: d.imapUseSmtpCreds !== false,
            imapUser: d.imapUser || '',
            imapPass: d.hasImapPass && d.imapUseSmtpCreds === false ? '••••••••' : '',
            hasImapPass: Boolean(d.hasImapPass),
            imapAllowedSenders: d.imapAllowedSenders || '',
            imapLookbackHours: Number(d.imapLookbackHours) || 72,
        };
        if (!testTo.value && d.fromEmail) testTo.value = d.fromEmail;
    } catch (e) {
        toast(e?.message || 'No se pudo cargar la configuración de correo.', 'error');
    } finally {
        loading.value = false;
    }
}

async function save() {
    saving.value = true;
    try {
        const res = await ApiClient.put('/email', form.value);
        const d = res?.data || {};
        form.value.smtpPass = d.hasSmtpPass ? '••••••••' : '';
        form.value.resendApiKey = d.hasResendApiKey ? '••••••••' : '';
        toast('Configuración de correo e IMAP guardada.', 'success');
    } catch (e) {
        toast(e?.message || 'Error guardando configuración.', 'error');
    } finally {
        saving.value = false;
    }
}

async function sendTest() {
    if (!testTo.value.trim()) { toast('Ingresa un correo de destino.', 'error'); return; }
    testing.value = true;
    try {
        const res = await ApiClient.post('/email/test', { ...form.value, testTo: testTo.value.trim() });
        toast(res?.message || 'Correo de prueba enviado.', 'success');
    } catch (e) {
        toast(e?.message || 'Error enviando correo de prueba.', 'error');
    } finally {
        testing.value = false;
    }
}

async function testImap() {
    testingImap.value = true;
    try {
        const res = await ApiClient.post('/email/test-imap', form.value);
        toast(res?.message || 'Conexión IMAP exitosa.', 'success');
    } catch (e) {
        toast(e?.message || 'No se pudo conectar por IMAP.', 'error');
    } finally {
        testingImap.value = false;
    }
}

onMounted(load);
</script>

<template>
    <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 text-xs">
        <div class="lg:col-span-8 space-y-4">
            <div class="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-2.5">
                    <div>
                        <h3 class="font-bold text-sm text-gray-900"><i class="fas fa-envelope mr-1.5 text-gray-400"></i>Correo electrónico saliente</h3>
                        <p class="text-[11px] text-gray-500">Envía confirmaciones y notificaciones vía Gmail/SMTP o Resend API.</p>
                    </div>
                    <label class="flex items-center gap-2 rounded-full border border-gray-200 bg-gray-50 px-3 py-1.5 text-[11px] font-bold cursor-pointer">
                        <input v-model="form.enabled" type="checkbox" class="accent-gray-900" />
                        <span>{{ form.enabled ? 'Activo' : 'Desactivado' }}</span>
                    </label>
                </div>

                <div class="grid grid-cols-2 gap-2">
                    <button type="button" :class="['rounded-xl border px-3 py-2 text-left cursor-pointer', form.provider === 'smtp' ? 'border-gray-900 bg-gray-50 text-gray-900 font-bold' : 'border-gray-200 text-gray-600']" @click="form.provider = 'smtp'">Gmail / SMTP</button>
                    <button type="button" :class="['rounded-xl border px-3 py-2 text-left cursor-pointer', form.provider === 'resend' ? 'border-gray-900 bg-gray-50 text-gray-900 font-bold' : 'border-gray-200 text-gray-600']" @click="form.provider = 'resend'">Resend API (HTTPS)</button>
                </div>

                <div v-if="form.provider === 'smtp'" class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div class="sm:col-span-6"><label class="block text-[11px] font-bold text-gray-700 mb-1">Servidor SMTP</label><input v-model="form.smtpHost" type="text" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <div class="sm:col-span-3"><label class="block text-[11px] font-bold text-gray-700 mb-1">Puerto</label><select v-model.number="form.smtpPort" class="w-full rounded-xl border border-gray-200 px-3 py-2" @change="form.smtpSecure = form.smtpPort === 465"><option :value="465">465 (SSL)</option><option :value="587">587 (TLS)</option><option :value="2525">2525</option></select></div>
                    <div class="sm:col-span-3 flex items-end"><button type="button" class="w-full rounded-xl border border-gray-200 bg-gray-50 px-2.5 py-2 text-[11px] font-bold cursor-pointer" @click="form.smtpHost = 'smtp.gmail.com'; form.smtpPort = 465; form.smtpSecure = true">Preset Gmail</button></div>
                    <div class="sm:col-span-6"><label class="block text-[11px] font-bold text-gray-700 mb-1">Usuario / Correo SMTP</label><input v-model="form.smtpUser" type="email" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <div class="sm:col-span-6"><label class="block text-[11px] font-bold text-gray-700 mb-1">Contraseña de aplicación</label><input v-model="form.smtpPass" type="password" autocomplete="new-password" placeholder="16 caracteres" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                </div>
                <div v-else>
                    <label class="block text-[11px] font-bold text-gray-700 mb-1">API Key de Resend</label>
                    <input v-model="form.resendApiKey" type="password" autocomplete="new-password" placeholder="re_..." class="w-full rounded-xl border border-gray-200 px-3 py-2 font-mono" />
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 border-t border-gray-100 pt-2.5">
                    <div><label class="block text-[11px] font-bold text-gray-700 mb-1">Nombre remitente</label><input v-model="form.fromName" type="text" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <div><label class="block text-[11px] font-bold text-gray-700 mb-1">Remitente (From)</label><input v-model="form.fromEmail" type="email" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <div><label class="block text-[11px] font-bold text-gray-700 mb-1">Reply-To</label><input v-model="form.replyTo" type="email" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                </div>

                <div class="flex justify-end border-t border-gray-100 pt-2.5">
                    <button type="button" :disabled="saving || loading" class="btn-system-primary px-4 py-2 rounded-xl font-bold cursor-pointer disabled:opacity-50" @click="save">{{ saving ? 'Guardando...' : 'Guardar correo' }}</button>
                </div>
            </div>

            <div class="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-2.5">
                    <div>
                        <h3 class="font-bold text-sm text-gray-900">Lectura IMAP — verificación de pagos (solo lectura)</h3>
                        <p class="text-[11px] text-gray-500">Consulta alertas bancarias oficiales sin borrar ni marcar correos.</p>
                    </div>
                    <label class="flex items-center gap-2 rounded-full border border-gray-200 bg-gray-50 px-3 py-1.5 text-[11px] font-bold cursor-pointer">
                        <input v-model="form.imapEnabled" type="checkbox" class="accent-gray-900" />
                        <span>{{ form.imapEnabled ? 'Activo' : 'Desactivado' }}</span>
                    </label>
                </div>
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <label class="flex items-center gap-2 text-[11px] cursor-pointer"><input v-model="form.imapUseSmtpCreds" type="checkbox" class="accent-gray-900" /><span>Usar las mismas credenciales SMTP/Gmail de arriba</span></label>
                    <button type="button" class="rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1 text-[10px] font-bold cursor-pointer" @click="form.imapHost = 'imap.gmail.com'; form.imapPort = 993; form.imapSecure = true">Preset Gmail IMAP</button>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div class="sm:col-span-5"><label class="block text-[11px] font-bold text-gray-700 mb-1">Servidor IMAP</label><input v-model="form.imapHost" type="text" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <div class="sm:col-span-3"><label class="block text-[11px] font-bold text-gray-700 mb-1">Puerto</label><select v-model.number="form.imapPort" class="w-full rounded-xl border border-gray-200 px-3 py-2"><option :value="993">993 (SSL)</option><option :value="143">143</option></select></div>
                    <div class="sm:col-span-4"><label class="block text-[11px] font-bold text-gray-700 mb-1">Ventana (horas)</label><input v-model.number="form.imapLookbackHours" type="number" min="6" max="336" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    <template v-if="!form.imapUseSmtpCreds">
                        <div class="sm:col-span-6"><label class="block text-[11px] font-bold text-gray-700 mb-1">Usuario IMAP</label><input v-model="form.imapUser" type="email" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                        <div class="sm:col-span-6"><label class="block text-[11px] font-bold text-gray-700 mb-1">Contraseña de aplicación IMAP</label><input v-model="form.imapPass" type="password" autocomplete="new-password" class="w-full rounded-xl border border-gray-200 px-3 py-2" /></div>
                    </template>
                </div>
                <div><label class="block text-[11px] font-bold text-gray-700 mb-1">Dominios bancarios autorizados</label><textarea v-model="form.imapAllowedSenders" rows="2" class="w-full rounded-xl border border-gray-200 px-3 py-2 font-mono text-[10px]"></textarea></div>
                <div class="flex flex-wrap justify-between gap-2 border-t border-gray-100 pt-2.5">
                    <button type="button" :disabled="testingImap" class="px-3 py-2 rounded-xl border border-gray-200 bg-gray-50 hover:bg-gray-100 font-bold cursor-pointer disabled:opacity-50" @click="testImap">{{ testingImap ? 'Probando IMAP...' : 'Probar lectura IMAP' }}</button>
                    <button type="button" :disabled="saving || loading" class="btn-system-primary px-4 py-2 rounded-xl font-bold cursor-pointer disabled:opacity-50" @click="save">Guardar cambios</button>
                </div>
            </div>
        </div>

        <div class="lg:col-span-4 space-y-4">
            <div class="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 space-y-2.5">
                <h3 class="font-bold text-sm text-gray-900">Probar envío de correo</h3>
                <input v-model="testTo" type="email" placeholder="destino@ejemplo.com" class="w-full rounded-xl border border-gray-200 px-3 py-2" />
                <button type="button" :disabled="testing" class="w-full px-3 py-2 rounded-xl border border-gray-200 bg-gray-50 hover:bg-gray-100 font-bold cursor-pointer disabled:opacity-50" @click="sendTest">{{ testing ? 'Enviando...' : 'Enviar correo de prueba' }}</button>
            </div>
        </div>
    </div>
</template>
