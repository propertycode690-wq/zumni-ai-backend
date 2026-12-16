import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';

export const MIN_TOKEN_KEY_LENGTH = 32;

/**
 * OAuth tokens are encrypted ONLY with the dedicated SOCIAL_TOKEN_ENCRYPTION_KEY (min 32 chars).
 * There is deliberately NO fallback to JWT_SECRET: rotating or leaking the session-signing secret must never affect, or
 * expose, stored social tokens.
 * Reports the key state WITHOUT exposing any key material: 'dedicated' | 'missing'.
 */
export function getTokenKeySource() {
  const key = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  return typeof key === 'string' && key.trim().length >= MIN_TOKEN_KEY_LENGTH ? 'dedicated' : 'missing';
}

export function isTokenKeyConfigured() {
  return getTokenKeySource() === 'dedicated';
}

function getEncryptionKey() {
  if (!isTokenKeyConfigured()) {
    const err = new Error(`SOCIAL_TOKEN_ENCRYPTION_KEY must be configured (at least ${MIN_TOKEN_KEY_LENGTH} characters) to encrypt or decrypt OAuth tokens.`);
    err.code = 'TOKEN_KEY_MISSING';
    throw err;
  }
  return crypto.createHash('sha256').update(process.env.SOCIAL_TOKEN_ENCRYPTION_KEY.trim()).digest();
}

/**
 * Encrypts a sensitive OAuth token using AES-256-GCM.
 * Returns null if plaintext is null/undefined/empty.
 */
export function encryptToken(plaintext) {
  if (!plaintext || typeof plaintext !== 'string') return null;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted OAuth token.
 */
export function decryptToken(payload) {
  if (!payload || typeof payload !== 'string') return null;
  let parts = payload.split(':');
  // Versioned format (future-ready): 'v1:iv:tag:data'. Legacy format: 'iv:tag:data' (still what encryptToken writes).
  if (parts.length === 4 && /^v\d+$/.test(parts[0])) {
    parts = parts.slice(1);
  }
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token format.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}
