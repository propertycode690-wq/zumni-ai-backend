import { getPrisma } from '../db/prisma.js';
import { config } from '../config/index.js';

const CACHE_TTL_MS = 15_000;

let cachedSettings = null;
let cacheExpiresAt = 0;

function parseBool(val, fallback) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function parsePositiveInt(val, fallback) {
  const n = parseInt(String(val ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getDefaultPlatformSettings() {
  return {
    maintenance_mode: false,
    default_model: config.ai?.ollamaDefaultModel || 'gemma3:4b',
    strict_citation_grounding: true,
    chat_hourly_cap: 60,
    search_hourly_cap: 30,
    session_timeout_minutes: 120
  };
}

export const PlatformSettingsService = {
  async getSettings() {
    const now = Date.now();
    if (cachedSettings && now < cacheExpiresAt) {
      return cachedSettings;
    }

    const defaults = getDefaultPlatformSettings();
    try {
      const prisma = getPrisma();
      const rows = await prisma.platform_settings.findMany({
        where: {
          setting_key: {
            in: [
              'maintenance_mode',
              'default_model',
              'strict_citation_grounding',
              'chat_hourly_cap',
              'search_hourly_cap',
              'session_timeout_minutes'
            ]
          }
        },
        select: { setting_key: true, setting_value: true }
      });

      const rawMap = {};
      for (const r of rows || []) {
        let parsed = r.setting_value;
        try {
          parsed = JSON.parse(r.setting_value);
        } catch {}
        rawMap[r.setting_key] = parsed;
      }

      const resolved = {
        maintenance_mode: parseBool(rawMap.maintenance_mode, defaults.maintenance_mode),
        default_model:
          typeof rawMap.default_model === 'string' && rawMap.default_model.trim()
            ? rawMap.default_model.trim()
            : defaults.default_model,
        strict_citation_grounding: parseBool(rawMap.strict_citation_grounding, defaults.strict_citation_grounding),
        chat_hourly_cap: parsePositiveInt(rawMap.chat_hourly_cap, defaults.chat_hourly_cap),
        search_hourly_cap: parsePositiveInt(rawMap.search_hourly_cap, defaults.search_hourly_cap),
        session_timeout_minutes: parsePositiveInt(rawMap.session_timeout_minutes, defaults.session_timeout_minutes)
      };

      cachedSettings = resolved;
      cacheExpiresAt = now + CACHE_TTL_MS;
      return resolved;
    } catch (err) {
      console.warn('[PlatformSettingsService] Failed to load platform_settings, using safe defaults:', err.message);
      return defaults;
    }
  },

  invalidateCache() {
    cachedSettings = null;
    cacheExpiresAt = 0;
  }
};
