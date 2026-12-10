const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const KEY_FILE = process.env.DATA_DIR
    ? path.join(path.resolve(process.env.DATA_DIR), 'crm_encryption.key')
    : path.resolve(__dirname, '../data/crm_encryption.key');

function rawToBuffer(raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
        return Buffer.from(raw, 'hex');
    }
    return crypto.createHash('sha256').update(String(raw)).digest();
}

function getKey() {
    if (process.env.CRM_ENCRYPTION_KEY && process.env.CRM_ENCRYPTION_KEY.trim().length >= 16) {
        return rawToBuffer(process.env.CRM_ENCRYPTION_KEY.trim());
    }
    try {
        if (fs.existsSync(KEY_FILE)) {
            const stored = fs.readFileSync(KEY_FILE, 'utf8').trim();
            if (/^[0-9a-fA-F]{64}$/.test(stored)) {
                return Buffer.from(stored, 'hex');
            }
        }
    } catch (_) {}

    const newKey = crypto.randomBytes(32).toString('hex');
    try {
        fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
        fs.writeFileSync(KEY_FILE, `${newKey}\n`, { mode: 0o600 });
    } catch (err) {
        console.warn('⚠️ [CRM Crypto] No se pudo persistir llave de cifrado:', err.message);
    }
    return Buffer.from(newKey, 'hex');
}

function encryptSecret(plaintext) {
    if (!plaintext) return null;
    const key = getKey();
    const iv = crypto.randomBytes(IV_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, encrypted, tag]).toString('base64');
}

function decryptSecret(payload) {
    if (!payload) return null;
    try {
        const key = getKey();
        const buf = Buffer.from(payload, 'base64');
        if (buf.length < IV_LENGTH + TAG_LENGTH) return null;
        const iv = buf.subarray(0, IV_LENGTH);
        const tag = buf.subarray(buf.length - TAG_LENGTH);
        const ciphertext = buf.subarray(IV_LENGTH, buf.length - TAG_LENGTH);
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch (_) {
        return null;
    }
}

function maskSecret(plaintext) {
    if (!plaintext || typeof plaintext !== 'string') return '';
    const trimmed = plaintext.trim();
    if (trimmed.length <= 8) return '••••••••';
    return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
}

module.exports = { encryptSecret, decryptSecret, maskSecret };
