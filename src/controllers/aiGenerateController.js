import { resolveAiProvider } from '../services/ai/index.js';
import { getPrisma } from '../db/prisma.js';
import {
  getAiGatewayLimits,
  enforceAiRateLimit,
  validateAiGenerateInput,
  createTimeoutAbortScope,
  classifyAiGatewayError,
  applyStrictCitationGrounding
} from '../services/ai/aiRequestGuard.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';
import { AdminAiToolsController } from './adminAiToolsController.js';

export class AiGenerateController {
  /**
   * Unified AI Generation Endpoint: POST /api/ai/generate
   * Generates dynamic content, code, custom agent outputs, SEO blueprints, or spreadsheet analytics
   * powered by active/resolved AI provider.
   */
  static async generate(req, res, next) {
    let scope = null;
    let quotaUserId = null;
    let quotaReserved = false;
    try {
      const limits = getAiGatewayLimits();
      const {
        prompt,
        systemPrompt,
        model,
        temperature,
        maxTokens,
        webSearch
      } = validateAiGenerateInput(req.body, limits);

      enforceAiRateLimit(req, limits);

      // Enforce EgoLytics BFOV Charts module availability if chart diagram generation is requested
      const isChartContext = req.body?.context === 'CHART' ||
        req.body?.templateKey === 'CHART' ||
        systemPrompt.includes('EgoLytics BFOV Charts');
      if (isChartContext) {
        try {
          const prisma = getPrisma();
          const sett = await prisma.platform_settings.findUnique({
            where: { setting_key: 'charts_module_enabled' },
            select: { setting_value: true }
          });
          if (sett && sett.setting_value === 'false') {
            const userRole = req.user?.role;
            if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN') {
              return res.status(403).json({
                success: false,
                error: 'EgoLytics BFOV Charts module is currently disabled by administrator.'
              });
            }
          }
        } catch (settErr) {
          console.warn('[AiGenerateController] Module availability check notice:', settErr.message);
        }
      }

      // Enforce CRM nErgy module availability if CRM AI generation is requested
      const isCrmContext = req.body?.context === 'CRM' ||
        req.body?.templateKey === 'CRM' ||
        systemPrompt.includes('CRM nErgy') ||
        systemPrompt.includes('CRM Copilot');
      if (isCrmContext) {
        try {
          const prisma = getPrisma();
          const sett = await prisma.platform_settings.findUnique({
            where: { setting_key: 'crm_module_enabled' },
            select: { setting_value: true }
          });
          if (sett && sett.setting_value === 'false') {
            const userRole = req.user?.role;
            if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN') {
              return res.status(403).json({
                success: false,
                error: 'CRM nErgy module is currently disabled by administrator.'
              });
            }
          }
        } catch (settErr) {
          console.warn('[AiGenerateController] CRM module check notice:', settErr.message);
        }
      }

      const toolId = typeof req.body?.toolId === 'string' && req.body.toolId.trim() ? req.body.toolId.trim() : null;
      const format = typeof req.body?.format === 'string' && req.body.format.trim() ? req.body.format.trim() : null;
      if (toolId || format) {
        try {
          await AdminAiToolsController.assertToolEnabled({ toolId, format });
        } catch (toolErr) {
          if (toolErr.statusCode === 403) {
            return res.status(403).json({ success: false, code: toolErr.code, error: toolErr.message });
          }
          throw toolErr;
        }
      }

      const platformSettings = await PlatformSettingsService.getSettings();
      quotaUserId = req.user?.id && !req.user?.isGuest ? req.user.id : null;
      if (quotaUserId) {
        try {
          await QuotaService.consumeQuota(quotaUserId, 'chat', 1, {
            details: {
              endpoint: '/api/ai/generate',
              ...(toolId ? { toolId } : {}),
              ...(format ? { format } : {})
            }
          });
          quotaReserved = true;
        } catch (qErr) {
          if (qErr instanceof QuotaExceededError) {
            return res.status(429).json({ success: false, code: qErr.code, error: qErr.message, limit: qErr.limit, used: qErr.used, remaining: qErr.remaining });
          }
          throw qErr;
        }
      }
      const effectiveModel = model || platformSettings.default_model;
      const provider = resolveAiProvider(effectiveModel);
      const messages = applyStrictCitationGrounding([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: prompt }
      ], platformSettings.strict_citation_grounding);

      scope = createTimeoutAbortScope({ res, timeoutMs: limits.timeoutMs });

      const rawResponse = await provider.generateResponse({
        model: effectiveModel,
        messages,
        webSearch,
        stream: false,
        temperature,
        maxTokens,
        signal: scope.signal
      });

      if (res.writableEnded) return;

      const content = typeof rawResponse === 'string' ? rawResponse : (rawResponse?.content || '');
      const wordCount = content.trim().split(/\s+/).filter(Boolean).length;

      return res.json({
        success: true,
        content,
        wordCount,
        model: rawResponse?.model || model || provider.name,
        timestamp: new Date().toISOString()
      });
    } catch (err) {
      if (quotaReserved && quotaUserId) {
        await QuotaService.releaseQuota(quotaUserId, 'chat', 1).catch(() => {});
      }
      if (res.writableEnded) return;
      const normalized = classifyAiGatewayError(err, scope);
      if (normalized.statusCode === 499) {
        return res.status(499).end();
      }
      if (normalized.statusCode === 429 && normalized.retryAfterSeconds) {
        res.setHeader('Retry-After', String(normalized.retryAfterSeconds));
      }
      if (normalized.statusCode >= 500) {
        console.error('[AiGenerateController] Error generating content:', err.message);
      }
      return res.status(normalized.statusCode).json({
        success: false,
        error: normalized.message,
        code: normalized.code
      });
    } finally {
      scope?.cleanup();
    }
  }
}

