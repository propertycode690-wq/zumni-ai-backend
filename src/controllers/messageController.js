import crypto from 'crypto';
import { config } from '../config/index.js';
import { MessageService } from '../services/messageService.js';
import { ConversationService } from '../services/conversationService.js';
import { AttachmentService } from '../services/attachmentService.js';
import { MemoryService } from '../services/memoryService.js';
import { AdvancedMemoryService } from '../ai/memory/advancedMemoryService.js';
import { ConversationSummarizer } from '../ai/memory/conversationSummarizer.js';
import { getAiProvider, resolveAiProvider } from '../services/ai/index.js';
import { getPool } from '../db/pool.js';
import { isBullMQActive, enqueueAiJob, AiStreamBridge } from '../services/queue/index.js';
import { CrmKnowledgeLoader } from '../ai/knowledge/crmKnowledgeLoader.js';
import { crmRagService } from '../ai/rag/crmRagService.js';
import { CrmQuestionClassifier } from '../ai/rag/crmQuestionClassifier.js';
import { CrmAnswerService } from '../ai/rag/crmAnswerService.js';
import { OrchestratorService } from '../ai/orchestrator/orchestratorService.js';
import {
  getAiGatewayLimits,
  enforceAiRateLimit,
  enforceHourlyCap,
  applyStrictCitationGrounding,
  validateChatMessageInput,
  createTimeoutAbortScope,
  classifyAiGatewayError,
  AiGatewayGuardError
} from '../services/ai/aiRequestGuard.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';

/**
 * Dispatches AI generation.
 * For high-concurrency cloud models (Grok, OpenAI, Gemini), requests are executed directly
 * in parallel using asynchronous non-blocking I/O.
 * 100+ concurrent users can stream simultaneously without waiting in queue!
 */
async function dispatchAiGeneration({
  jobId,
  conversationId,
  userId,
  model,
  messages,
  attachments,
  userMemories,
  webSearch,
  stream,
  onChunk,
  signal
}) {
  const aiProvider = resolveAiProvider(model);

  // If BullMQ + Redis is active AND model is local Ollama, queue through BullMQ
  if (isBullMQActive() && aiProvider.name === 'ollama') {
    try {
      const streamPromise = new Promise((resolve, reject) => {
        AiStreamBridge.subscribe(jobId, {
          onChunk,
          onDone: resolve,
          onError: reject
        }).catch(reject);
      });

      await enqueueAiJob({
        jobId,
        conversationId,
        userId,
        model,
        messages,
        attachments,
        userMemories,
        webSearch,
        stream
      });

      return await streamPromise;
    } catch (queueErr) {
      console.warn(`[BullMQ Dispatch] Enqueue error, falling back to direct inference:`, queueErr.message);
    }
  }

  // HIGH-CONCURRENCY PARALLEL EXECUTION:
  // Each user gets their own streaming HTTP request in parallel.
  return aiProvider.generateResponse({
    model,
    messages,
    attachments,
    userMemories,
    webSearch,
    stream,
    onChunk,
    signal
  });
}

export class MessageController {
  static async sendMessage(req, res, next) {
    const { conversationId } = req.params;
    const { content, model, stream = false, attachmentIds = [], webSearch = false, history = [] } = req.body || {};

    const limits = getAiGatewayLimits();
    let platformSettings;
    try {
      validateChatMessageInput(req.body, limits, { requireContent: true });
      enforceAiRateLimit(req, limits);
      platformSettings = await PlatformSettingsService.getSettings();
      enforceHourlyCap(req, {
        bucketPrefix: 'chat-hourly',
        maxPerHour: platformSettings.chat_hourly_cap,
        code: 'CHAT_HOURLY_CAP_EXCEEDED',
        label: 'chat requests'
      });
      if (req.user?.id && !req.user?.isGuest) {
        await QuotaService.consumeQuota(req.user.id, 'chat', 1, { details: { endpoint: 'sendMessage', conversationId } });
      }
    } catch (guardErr) {
      if (guardErr instanceof QuotaExceededError) {
        return res.status(429).json({
          success: false,
          error: guardErr.message,
          code: guardErr.code,
          limit: guardErr.limit,
          used: guardErr.used,
          remaining: guardErr.remaining
        });
      }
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

    const isGuest = Boolean(req.user?.isGuest);
    const pool = getPool();
    const defaultModel = platformSettings.default_model || config.ai.ollamaDefaultModel || 'gemma3:4b';
    const effectiveModel = model || defaultModel;
    let scope = null;

    try {
      let userMessage = null;
      let contextMessages = [];
      let userMemories = [];
      let attachmentsData = [];

      if (!isGuest) {
        // 1. Authenticated User: Verify or auto-create conversation in MySQL
        let [convRows] = await pool.query(
          'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
          [conversationId, req.user.id]
        );

        let isFirstMessage = false;
        if (convRows.length === 0) {
          const titleSnippet = content.trim().slice(0, 36) + (content.trim().length > 36 ? '...' : '');
          await ConversationService.createConversation({
            id: conversationId,
            userId: req.user.id,
            title: titleSnippet,
            model: effectiveModel
          });
          isFirstMessage = true;
        } else {
          const [existingMsgCount] = await pool.query(
            'SELECT COUNT(*) as count FROM messages WHERE conversation_id = ?',
            [conversationId]
          );
          isFirstMessage = existingMsgCount[0].count === 0;
          if (isFirstMessage) {
            const titleSnippet = content.trim().slice(0, 36) + (content.trim().length > 36 ? '...' : '');
            await pool.query('UPDATE conversations SET title = ? WHERE id = ?', [titleSnippet, conversationId]);
          }
        }

        // 2. Save user message to database
        userMessage = await MessageService.saveUserMessage({
          conversationId,
          content: content.trim(),
          model: model || null
        });

        // 3. Link attachments if any
        if (attachmentIds && attachmentIds.length > 0) {
          await AttachmentService.linkAttachmentsToMessage(attachmentIds, userMessage.id);
          const placeholders = attachmentIds.map(() => '?').join(',');
          const [attRows] = await pool.query(
            `SELECT * FROM attachments WHERE id IN (${placeholders})`,
            attachmentIds
          );
          attachmentsData = attRows;
        }

        // 4. Build bounded context window (recent 6 messages)
        contextMessages = await MessageService.buildConversationContext(conversationId, 6);

        // Multi-Software AI Orchestrator
        let resolvedSoftwareId = null;
        try {
          const orchResult = await OrchestratorService.orchestrate({
            prompt: content,
            conversationHistory: contextMessages,
            requestContext: req
          });

          if (orchResult && orchResult.softwareId) {
            resolvedSoftwareId = orchResult.softwareId;
          }

          if (orchResult && orchResult.handled && orchResult.systemPrompt) {
            contextMessages.unshift({
              role: 'system',
              content: orchResult.systemPrompt
            });
          }
        } catch (orchErr) {
          console.warn('[AI Orchestrator] Error, falling back to direct CRM check:', orchErr.message);
          const classification = CrmQuestionClassifier.classify(content, contextMessages);
          if (classification.isCrmRelated) {
            resolvedSoftwareId = 'crm-nergy';
            const fallbackPrompt = await CrmKnowledgeLoader.buildCrmSystemPrompt(content);
            contextMessages.unshift({ role: 'system', content: fallbackPrompt });
          }
        }

        // Advanced Contextual Memory Retrieval
        try {
          const [msgCountRows] = await pool.query(
            'SELECT COUNT(*) as count FROM messages WHERE conversation_id = ?',
            [conversationId]
          );
          if (msgCountRows[0].count >= 8) {
            const allMessages = await MessageService.listMessages(conversationId, { limit: 20 });
            await AdvancedMemoryService.summarizeAndPersistConversation({
              userId: req.user.id,
              conversationId,
              messages: allMessages
            });
          }

          userMemories = await AdvancedMemoryService.getContextualMemories({
            userId: req.user.id,
            conversationId,
            softwareId: resolvedSoftwareId,
            projectId: req.body?.projectId || null,
            limit: 6
          });
        } catch (memErr) {
          console.warn('[Advanced Memory] Falling back to standard user memories:', memErr.message);
          userMemories = await MemoryService.getMemories(req.user.id);
        }
      } else {
        // GUEST MODE: Pure in-memory! No saving to MySQL tables!
        userMessage = {
          id: `guest_msg_${Date.now()}`,
          conversation_id: conversationId,
          role: 'user',
          content: content.trim(),
          created_at: new Date().toISOString(),
          isGuest: true
        };

        // Context from current session history (passed from client) + current prompt
        if (Array.isArray(history) && history.length > 0) {
          contextMessages = history.slice(-6).map((m) => ({
            role: m.role || 'user',
            content: m.content || ''
          }));
          const lastMsg = contextMessages[contextMessages.length - 1];
          if (!lastMsg || lastMsg.role !== 'user' || lastMsg.content !== content.trim()) {
            contextMessages.push({
              role: 'user',
              content: content.trim()
            });
          }
        } else {
          contextMessages = [{ role: 'user', content: content.trim() }];
        }
      }

      // Safety guarantee: ensure the current user prompt is always the final message in contextMessages
      const lastContext = contextMessages[contextMessages.length - 1];
      if (!lastContext || lastContext.role !== 'user' || lastContext.content !== content.trim()) {
        contextMessages.push({
          role: 'user',
          content: content.trim()
        });
      }

      // 5. Generate unique Job ID and setup server timeout + client-disconnect abort handler
      contextMessages = applyStrictCitationGrounding(contextMessages, platformSettings.strict_citation_grounding);
      const jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      scope = createTimeoutAbortScope({ res, timeoutMs: limits.timeoutMs });
      const onDisconnect = () => {
        if (isBullMQActive()) {
          AiStreamBridge.publishAbort(jobId);
        }
      };
      scope.signal.addEventListener('abort', onDisconnect, { once: true });

      // Handle streaming SSE
      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        // Send user message event
        res.write(`event: user_message\ndata: ${JSON.stringify(userMessage)}\n\n`);

        let accumulatedContent = '';

        try {
          const aiResult = await dispatchAiGeneration({
            jobId,
            conversationId,
            userId: req.user.id,
            model: effectiveModel,
            messages: contextMessages,
            attachments: attachmentsData,
            userMemories,
            webSearch: Boolean(webSearch),
            stream: true,
            onChunk: (chunk) => {
              accumulatedContent += chunk;
              res.write(`event: chunk\ndata: ${JSON.stringify({ delta: chunk })}\n\n`);
            },
            signal: scope.signal
          });

          // Save completed assistant message (only if NOT guest)
          let assistantMessage = null;
          if (!isGuest) {
            assistantMessage = await MessageService.saveAssistantMessage({
              conversationId,
              content: accumulatedContent || aiResult.content,
              status: 'completed',
              model: aiResult.model || model,
              tokensUsed: aiResult.tokensUsed || 0
            });
          } else {
            assistantMessage = {
              id: `guest_assist_${Date.now()}`,
              conversation_id: conversationId,
              role: 'assistant',
              content: accumulatedContent || aiResult.content,
              status: 'completed',
              model: aiResult.model || model,
              created_at: new Date().toISOString(),
              isGuest: true
            };
          }

          res.write(`event: done\ndata: ${JSON.stringify({ message: assistantMessage })}\n\n`);
          res.end();
        } catch (genErr) {
          console.error('[AI Generation Error]', genErr.message);
          const normalized = classifyAiGatewayError(genErr, scope);
          const wasCancelled = scope.wasClientAborted() && !scope.didTimeout();

          if (!isGuest && scope.signal.aborted) {
            await pool.query('UPDATE messages SET status = ? WHERE id = ?', ['cancelled', userMessage.id]);
          }

          let failedMessage = null;
          const failureText = wasCancelled
            ? 'Generation was stopped by user.'
            : normalized.message;
          if (!isGuest) {
            failedMessage = await MessageService.saveAssistantMessage({
              conversationId,
              content: failureText,
              status: wasCancelled ? 'cancelled' : 'failed',
              model: effectiveModel
            });
          } else {
            failedMessage = {
              id: `guest_failed_${Date.now()}`,
              conversation_id: conversationId,
              role: 'assistant',
              content: failureText,
              status: wasCancelled ? 'cancelled' : 'failed',
              model: effectiveModel,
              isGuest: true
            };
          }

          if (!res.writableEnded) {
            res.write(
              `event: error\ndata: ${JSON.stringify({
                error: normalized.message,
                code: normalized.code,
                message: failedMessage
              })}\n\n`
            );
            res.end();
          }
        }
      } else {
        // Non-streaming standard response
        try {
          const aiResult = await dispatchAiGeneration({
            jobId,
            conversationId,
            userId: req.user.id,
            model: effectiveModel,
            messages: contextMessages,
            attachments: attachmentsData,
            userMemories,
            webSearch: Boolean(webSearch),
            stream: false,
            signal: scope.signal
          });

          let assistantMessage = null;
          if (!isGuest) {
            assistantMessage = await MessageService.saveAssistantMessage({
              conversationId,
              content: aiResult.content,
              status: 'completed',
              model: aiResult.model || effectiveModel,
              tokensUsed: aiResult.tokensUsed || 0
            });
          } else {
            assistantMessage = {
              id: `guest_assist_${Date.now()}`,
              conversation_id: conversationId,
              role: 'assistant',
              content: aiResult.content,
              status: 'completed',
              model: aiResult.model || effectiveModel,
              created_at: new Date().toISOString(),
              isGuest: true
            };
          }

          res.status(201).json({
            success: true,
            userMessage,
            assistantMessage
          });
        } catch (genErr) {
          console.error('[AI Generation Error]', genErr.message);
          const normalized = classifyAiGatewayError(genErr, scope);
          if (res.writableEnded) return;
          if (normalized.statusCode === 499) {
            return res.status(499).end();
          }
          res.status(normalized.statusCode).json({
            success: false,
            error: normalized.message,
            code: normalized.code,
            userMessage
          });
        }
      }
    } catch (err) {
      next(err);
    } finally {
      scope?.cleanup();
    }
  }

  static async listMessages(req, res, next) {
    try {
      const { conversationId } = req.params;
      const { limit = 50, offset = 0 } = req.query;
      const isGuest = Boolean(req.user?.isGuest);

      if (isGuest) {
        return res.json({ success: true, messages: [] });
      }

      const pool = getPool();
      const [convRows] = await pool.query(
        'SELECT id FROM conversations WHERE id = ? AND user_id = ?',
        [conversationId, req.user.id]
      );

      if (convRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Conversation not found or unauthorized' });
      }

      const messages = await MessageService.listMessages(conversationId, { limit, offset });
      res.json({ success: true, messages });
    } catch (err) {
      next(err);
    }
  }

  static async regenerateMessage(req, res, next) {
    const { conversationId } = req.params;
    const { model, history = [] } = req.body || {};
    const limits = getAiGatewayLimits();
    let scope = null;
    let platformSettings;

    try {
      validateChatMessageInput(req.body, limits, { requireContent: false });
      enforceAiRateLimit(req, limits);
      platformSettings = await PlatformSettingsService.getSettings();
      enforceHourlyCap(req, {
        bucketPrefix: 'chat-hourly',
        maxPerHour: platformSettings.chat_hourly_cap,
        code: 'CHAT_HOURLY_CAP_EXCEEDED',
        label: 'chat requests'
      });
      if (req.user?.id && !req.user?.isGuest) {
        await QuotaService.consumeQuota(req.user.id, 'chat', 1, { details: { endpoint: 'sendMessage', conversationId } });
      }
    } catch (guardErr) {
      if (guardErr instanceof QuotaExceededError) {
        return res.status(429).json({
          success: false,
          error: guardErr.message,
          code: guardErr.code,
          limit: guardErr.limit,
          used: guardErr.used,
          remaining: guardErr.remaining
        });
      }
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

    const isGuest = Boolean(req.user?.isGuest);

    try {
      const pool = getPool();
      let contextMessages = [];

      if (!isGuest) {
        const [convRows] = await pool.query(
          'SELECT id FROM conversations WHERE id = ? AND user_id = ?',
          [conversationId, req.user.id]
        );

        if (convRows.length === 0) {
          return res.status(404).json({ success: false, error: 'Conversation not found or unauthorized' });
        }

        const [userMsgRows] = await pool.query(
          "SELECT * FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1",
          [conversationId]
        );

        if (userMsgRows.length === 0) {
          return res.status(400).json({ success: false, error: 'No previous user message to regenerate' });
        }

        contextMessages = await MessageService.buildConversationContext(conversationId, 10);
      } else {
        if (Array.isArray(history) && history.length > 0) {
          contextMessages = history.slice(-6).map((m) => ({
            role: m.role || 'user',
            content: m.content || ''
          }));
        } else {
          return res.status(400).json({ success: false, error: 'No previous user message to regenerate' });
        }
      }

      let userMemories = [];
      if (!isGuest) {
        try {
          userMemories = await AdvancedMemoryService.getContextualMemories({
            userId: req.user.id,
            conversationId,
            limit: 6
          });
        } catch {
          userMemories = await MemoryService.getMemories(req.user.id);
        }
      }

      contextMessages = applyStrictCitationGrounding(contextMessages, platformSettings.strict_citation_grounding);
      const jobId = `regen_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      scope = createTimeoutAbortScope({ res, timeoutMs: limits.timeoutMs });

      const aiResult = await dispatchAiGeneration({
        jobId,
        conversationId,
        userId: req.user.id,
        model: model || platformSettings.default_model || 'grok-4.20-0309-non-reasoning',
        messages: contextMessages,
        attachments: [],
        userMemories,
        webSearch: false,
        stream: false,
        signal: scope.signal
      });

      let assistantMessage = null;
      if (!isGuest) {
        assistantMessage = await MessageService.saveAssistantMessage({
          conversationId,
          content: aiResult.content,
          status: 'completed',
          model: aiResult.model || model,
          tokensUsed: aiResult.tokensUsed || 0
        });
      } else {
        assistantMessage = {
          id: `guest_regen_${Date.now()}`,
          conversation_id: conversationId,
          role: 'assistant',
          content: aiResult.content,
          status: 'completed',
          model: aiResult.model || model,
          created_at: new Date().toISOString(),
          isGuest: true
        };
      }

      if (!res.writableEnded) {
        res.json({
          success: true,
          assistantMessage
        });
      }
    } catch (err) {
      if (res.writableEnded) return;
      if (err instanceof AiGatewayGuardError || scope?.didTimeout() || scope?.wasClientAborted() || err?.name === 'AbortError') {
        const normalized = classifyAiGatewayError(err, scope);
        if (normalized.statusCode === 499) {
          return res.status(499).end();
        }
        return res.status(normalized.statusCode).json({
          success: false,
          error: normalized.message,
          code: normalized.code
        });
      }
      console.error('[AI Regenerate Error]', err.message);
      return res.status(502).json({
        success: false,
        error: 'AI provider request failed. Please retry.',
        code: 'AI_UPSTREAM_ERROR'
      });
    } finally {
      scope?.cleanup();
    }
  }
}
