import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

export class CrmSyncConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CrmSyncConfigError';
    this.statusCode = 500;
  }
}

function getEncryptionKey() {
  const raw = process.env.CRM_SYNC_ENCRYPTION_KEY;
  if (!raw || typeof raw !== 'string' || raw.trim().length < 16) {
    throw new CrmSyncConfigError('CRM_SYNC_ENCRYPTION_KEY is missing or invalid.');
  }
  return crypto.createHash('sha256').update(raw.trim(), 'utf8').digest();
}

export function encryptCredentials(credentials) {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new Error('Credentials must be a non-null object.');
  }
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const plaintext = JSON.stringify(credentials);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptCredentials(payload) {
  if (!payload || typeof payload !== 'string') {
    throw new Error('Encrypted credentials payload is required.');
  }
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted credentials format.');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}
