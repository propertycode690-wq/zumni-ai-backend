import { SearchService } from '../services/searchService.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { enforceHourlyCap, classifyAiGatewayError } from '../services/ai/aiRequestGuard.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';

export class SearchController {
  static async search(req, res, next) {
    try {
      const { q = '', limit = 20 } = req.query;
      try {
        const platformSettings = await PlatformSettingsService.getSettings();
        enforceHourlyCap(req, {
          bucketPrefix: 'search-hourly',
          maxPerHour: platformSettings.search_hourly_cap,
          code: 'SEARCH_HOURLY_CAP_EXCEEDED',
          label: 'search requests'
        });
      } catch (guardErr) {
        const normalized = classifyAiGatewayError(guardErr);
        if (normalized.statusCode === 429 && normalized.retryAfterSeconds) {
          res.setHeader('Retry-After', String(normalized.retryAfterSeconds));
        }
        return res.status(normalized.statusCode).json({
          success: false,
          error: normalized.message,
          code: normalized.code
        });
      }
      if (!q.trim()) {
        return res.json({ success: true, query: '', conversations: [], messages: [], totalCount: 0 });
      }

      let quotaReservation = null;
      let quotaReleased = false;
      const releaseReservedQuota = async () => {
        if (!quotaReservation || quotaReservation.duplicate || quotaReleased || !req.user?.id) return;
        quotaReleased = true;
        await QuotaService.releaseQuota(req.user.id, 'search', 1, { recordId: quotaReservation.recordId }).catch(() => {});
      };

      if (req.user?.id && !req.user?.isGuest) {
        try {
          const rawKey = req.headers?.['idempotency-key'];
          const idempotencyKey = rawKey ? `search:${req.user.id}:${String(rawKey)}` : null;
          quotaReservation = await QuotaService.consumeQuota(req.user.id, 'search', 1, {
            idempotencyKey,
            details: { query: q.trim().slice(0, 80) }
          });
        } catch (qErr) {
          if (qErr instanceof QuotaExceededError) {
            return res.status(429).json({ success: false, code: qErr.code, error: qErr.message, limit: qErr.limit, used: qErr.used, remaining: qErr.remaining });
          }
          throw qErr;
        }
      }

      try {
        const results = await SearchService.search({
          userId: req.user.id,
          query: q,
          limit
        });

        res.json({ success: true, ...results });
      } catch (searchErr) {
        await releaseReservedQuota();
        throw searchErr;
      }
    } catch (err) {
      next(err);
    }
  }

  static async getHistory(req, res, next) {
    try {
      const { limit = 15 } = req.query;
      const history = await SearchService.getSearchHistory(req.user.id, limit);
      res.json({ success: true, history });
    } catch (err) {
      next(err);
    }
  }

  static async deleteHistoryItem(req, res, next) {
    try {
      const { id } = req.params;
      const result = await SearchService.deleteSearchHistoryItem(id, req.user.id);
      res.json({ success: true, result });
    } catch (err) {
      next(err);
    }
  }

  static async clearHistory(req, res, next) {
    try {
      const result = await SearchService.clearSearchHistory(req.user.id);
      res.json({ success: true, result });
    } catch (err) {
      next(err);
    }
  }
}

