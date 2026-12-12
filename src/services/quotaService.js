import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';

export class QuotaExceededError extends Error {
  constructor(message, { dimension, limit = 0, used = 0, remaining = 0 } = {}) {
    super(message);
    this.name = 'QuotaExceededError';
    this.statusCode = 429;
    this.code = 'QUOTA_EXCEEDED';
    this.dimension = dimension;
    this.limit = limit;
    this.used = used;
    this.remaining = remaining;
  }
}

const DIMENSION_MAP = {
  chat: { usedCol: 'used_chats', maxCol: 'max_chats_per_month', opType: 'CHAT' },
  search: { usedCol: 'used_searches', maxCol: 'max_searches_per_month', opType: 'SEARCH' },
  storage: { usedCol: 'used_storage_bytes', maxCol: 'max_storage_bytes', opType: 'STORAGE' }
};

const PLAN_LIMITS = {
  plan_free: {
    planTier: 'Starter Workspace',
    maxChats: 50,
    maxSearches: 25,
    maxStorageBytes: 100 * 1024 * 1024, // 100MB
  },
  plan_pro: {
    planTier: 'Pro Creator & Marketer',
    maxChats: 1000,
    maxSearches: 500,
    maxStorageBytes: 10 * 1024 * 1024 * 1024, // 10GB
  },
  plan_enterprise: {
    planTier: 'Business & Agency Suite',
    maxChats: 10000,
    maxSearches: 5000,
    maxStorageBytes: 50 * 1024 * 1024 * 1024, // 50GB
  },
};

function computeNextResetDate(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

export const QuotaService = {
  computeNextResetDate,

  async resolvePlanLimits(userId) {
    const prisma = getPrisma();
    try {
      const subRows = await prisma.$queryRawUnsafe(
        `SELECT s.plan_id, p.name AS plan_name
         FROM user_subscriptions s
         LEFT JOIN pricing_plans p ON p.id = s.plan_id
         WHERE s.user_id = ? AND s.status = 'ACTIVE'
         ORDER BY s.started_at DESC
         LIMIT 1`,
        userId
      );
      if (subRows && subRows.length > 0) {
        const planId = subRows[0].plan_id;
        if (PLAN_LIMITS[planId]) return PLAN_LIMITS[planId];
        return {
          planTier: subRows[0].plan_name || PLAN_LIMITS.plan_free.planTier,
          ...PLAN_LIMITS.plan_free,
        };
      }
    } catch {
      // Fallback to Starter Workspace limits if subscription lookup fails
    }
    return PLAN_LIMITS.plan_free;
  },

  async ensureUserQuota(userId) {
    if (!userId) return null;
    const prisma = getPrisma();
    const limits = await this.resolvePlanLimits(userId);
    let quota = await prisma.user_quotas.findUnique({ where: { user_id: userId } });

    if (!quota) {
      const id = `qt_${crypto.randomUUID().slice(0, 12)}`;
      const nextReset = computeNextResetDate();
      await prisma.$executeRawUnsafe(
        `INSERT IGNORE INTO user_quotas
          (id, user_id, plan_tier, max_chats_per_month, used_chats, max_searches_per_month, used_searches, max_storage_bytes, used_storage_bytes, reset_date)
         VALUES (?, ?, ?, ?, 0, ?, 0, ?, 0, ?)`,
        id, userId, limits.planTier, limits.maxChats, limits.maxSearches, limits.maxStorageBytes, nextReset
      );
      return prisma.user_quotas.findUnique({ where: { user_id: userId } });
    }

    // Sync plan limits on upgrade/downgrade
    if (
      quota.plan_tier !== limits.planTier ||
      Number(quota.max_chats_per_month) !== limits.maxChats ||
      Number(quota.max_searches_per_month) !== limits.maxSearches ||
      Number(quota.max_storage_bytes) !== limits.maxStorageBytes
    ) {
      quota = await prisma.user_quotas.update({
        where: { user_id: userId },
        data: {
          plan_tier: limits.planTier,
          max_chats_per_month: limits.maxChats,
          max_searches_per_month: limits.maxSearches,
          max_storage_bytes: limits.maxStorageBytes
        }
      });
    }

    // Atomic monthly billing-period rollover (preserves used_storage_bytes & usage_records)
    const now = new Date();
    if (quota.reset_date && new Date(quota.reset_date).getTime() <= now.getTime()) {
      const nowSql = now.toISOString().slice(0, 19).replace('T', ' ');
      const nextReset = computeNextResetDate(now);
      await prisma.$executeRawUnsafe(
        `UPDATE user_quotas
         SET used_chats = 0, used_searches = 0, reset_date = ?
         WHERE user_id = ? AND reset_date <= ?`,
        nextReset, userId, nowSql
      );
      const refreshed = await prisma.user_quotas.findUnique({ where: { user_id: userId } });
      if (refreshed) quota = refreshed;
    }

    return quota;
  },

  async checkQuota(userId, dimension, units = 1) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg) throw new Error(`Unknown quota dimension: ${dimension}`);
    const quota = await this.ensureUserQuota(userId);
    if (!quota) {
      throw new QuotaExceededError('Quota record unavailable.', { dimension, limit: 0, used: 0, remaining: 0 });
    }
    const limit = Number(quota[cfg.maxCol] ?? 0);
    const used = Number(quota[cfg.usedCol] ?? 0);
    const remaining = Math.max(0, limit - used);
    if (used + units > limit) {
      throw new QuotaExceededError(`Monthly ${dimension} quota exceeded.`, { dimension, limit, used, remaining });
    }
    return { limit, used, remaining };
  },

  async consumeQuota(userId, dimension, units = 1, { idempotencyKey = null, details = null } = {}) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg) throw new Error(`Unknown quota dimension: ${dimension}`);
    const prisma = getPrisma();

    if (idempotencyKey) {
      const recordId = `use_${crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24)}`;
      const existing = await prisma.usage_records.findUnique({ where: { id: recordId }, select: { id: true } });
      if (existing) {
        return { duplicate: true, recordId };
      }
    }

    await this.ensureUserQuota(userId);

    const affected = await prisma.$executeRawUnsafe(
      `UPDATE user_quotas
       SET ${cfg.usedCol} = ${cfg.usedCol} + ?
       WHERE user_id = ? AND (${cfg.usedCol} + ?) <= ${cfg.maxCol}`,
      units, userId, units
    );

    if (!affected) {
      const q = (await prisma.user_quotas.findUnique({ where: { user_id: userId } })) || {};
      const limit = Number(q[cfg.maxCol] ?? 0);
      const used = Number(q[cfg.usedCol] ?? 0);
      throw new QuotaExceededError(`Monthly ${dimension} quota exceeded.`, {
        dimension,
        limit,
        used,
        remaining: Math.max(0, limit - used)
      });
    }

    const recordId = idempotencyKey
      ? `use_${crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24)}`
      : `use_${crypto.randomUUID().slice(0, 16)}`;

    await prisma.$executeRawUnsafe(
      `INSERT IGNORE INTO usage_records (id, user_id, operation_type, units, details)
       VALUES (?, ?, ?, ?, ?)`,
      recordId, userId, cfg.opType, units, details ? JSON.stringify(details) : null
    );

    return { duplicate: false, recordId };
  },

  async releaseQuota(userId, dimension, units = 1, { recordId = null } = {}) {
    const cfg = DIMENSION_MAP[dimension];
    if (!cfg || !userId) return;
    const prisma = getPrisma();
    await prisma.$executeRawUnsafe(
      `UPDATE user_quotas
       SET ${cfg.usedCol} = GREATEST(0, ${cfg.usedCol} - ?)
       WHERE user_id = ?`,
      units, userId
    );
    if (recordId) {
      await prisma.usage_records.deleteMany({ where: { id: recordId, user_id: userId } });
    }
  }
};
