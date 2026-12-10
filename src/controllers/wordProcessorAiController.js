import { WordProcessorAiService, WordProcessorAiError } from '../services/wordProcessorAiService.js';

export class WordProcessorAiController {
  /**
   * GET /api/office/ai/status
   * Returns Word Processor AI gateway availability, active provider, limits, and supported actions.
   */
  static async getStatus(req, res) {
    try {
      if (!req.user || req.user.isGuest || !req.user.id) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required to access Word Processor AI.',
          code: 'WP_AI_UNAUTHENTICATED'
        });
      }

      const status = WordProcessorAiService.getStatus();
      return res.status(200).json(status);
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: 'Failed to inspect Word Processor AI configuration.',
        code: 'WP_AI_STATUS_ERROR'
      });
    }
  }

  /**
   * POST /api/office/ai/assist
   * Executes one of the 14 Word Processor AI writing actions.
   */
  static async assist(req, res) {
    if (!req.user || req.user.isGuest || !req.user.id) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required to use the AI Writing Assistant.',
        code: 'WP_AI_UNAUTHENTICATED'
      });
    }

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort(new Error('Client closed connection'));
      }
    };
    res.on('close', onClose);

    try {
      const result = await WordProcessorAiService.assist({
        userId: req.user.id,
        body: req.body,
        signal: abortController.signal
      });

      if (res.writableEnded) return;
      return res.status(200).json(result);
    } catch (err) {
      if (res.writableEnded) return;

      if (err instanceof WordProcessorAiError) {
        if (err.statusCode === 499) {
          return res.status(499).end();
        }
        if (err.statusCode === 429 && err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        return res.status(err.statusCode).json({
          success: false,
          error: err.message,
          code: err.code
        });
      }

      return res.status(500).json({
        success: false,
        error: 'Word Processor AI request failed unexpectedly.',
        code: 'WP_AI_INTERNAL_ERROR'
      });
    } finally {
      res.off('close', onClose);
    }
  }
}
