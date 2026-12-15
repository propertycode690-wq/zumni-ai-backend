import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';

let keyWarningLogged = false;

/**
 * Reports which key source is active WITHOUT exposing any key material.
 * 'dedicated' = SOCIAL_TOKEN_ENCRYPTION_KEY, 'jwt-fallback' = JWT_SECRET, 'missing' = none usable.
 */
export function getTokenKeySource() {
  if (process.env.SOCIAL_TOKEN_ENCRYPTION_KEY && process.env.SOCIAL_TOKEN_ENCRYPTION_KEY.length >= 16) return 'dedicated';
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16) return 'jwt-fallback';
  return 'missing';
}

function getEncryptionKey() {
  const secret = process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error('SOCIAL_TOKEN_ENCRYPTION_KEY or JWT_SECRET must be configured to encrypt OAuth tokens.');
  }
  if (!keyWarningLogged && getTokenKeySource() === 'jwt-fallback') {
    keyWarningLogged = true;
    console.warn('[tokenCrypto] SOCIAL_TOKEN_ENCRYPTION_KEY is not set; falling back to JWT_SECRET for OAuth token encryption. Plan a key transition before rotating JWT_SECRET.');
  }
  return crypto.createHash('sha256').update(secret).digest();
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
