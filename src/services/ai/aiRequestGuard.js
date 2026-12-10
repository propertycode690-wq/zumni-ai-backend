/**
 * Shared AI Gateway Request Guard
 *
 * Provides per-actor rate limiting, input/history size validation,
 * parameter clamping, server-side timeout + client-disconnect AbortController
 * management, and sanitized upstream error normalization.
 *
 * Storage Note: Uses an in-memory sliding-window Map per Node.js process
 * (matching socialAiService.js and wordProcessorAiService.js). In multi-instance
 * deployments with Redis enabled (src/services/queue/redisConnection.js), this
 * can be backed by Redis INCR/ZSET for distributed enforcement.
 */

const aiRateBuckets = new Map();
const hourlyRateBuckets = new Map();
const MAX_RATE_BUCKET_KEYS = 5000;
const HOURLY_WINDOW_MS = 3_600_000;

export const STRICT_CITATION_INSTRUCTION =
  'STRICT CITATION GROUNDING POLICY: Only state factual claims that are directly supported by the provided context or retrieved sources. Do not fabricate citations, URLs, or facts. If the provided context or sources do not contain enough information, state that explicitly.';

export class AiGatewayGuardError extends Error {
  constructor(statusCode, message, code = 'AI_GUARD_ERROR', extra = {}) {
    super(message);
    this.name = 'AiGatewayGuardError';
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, extra);
  }
}

function parsePositiveInt(val, fallback) {
  const n = parseInt(String(val ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getAiGatewayLimits(env = process.env) {
  return {
    authRateLimitPerMin: parsePositiveInt(env.AI_RATE_LIMIT_AUTH_PER_MIN, 30),
    guestRateLimitPerMin: parsePositiveInt(env.AI_RATE_LIMIT_GUEST_PER_MIN, 10),
    rateWindowMs: parsePositiveInt(env.AI_RATE_LIMIT_WINDOW_MS, 60_000),
    maxPromptChars: parsePositiveInt(env.AI_MAX_PROMPT_CHARS, 20_000),
    maxSystemPromptChars: parsePositiveInt(env.AI_MAX_SYSTEM_PROMPT_CHARS, 8_000),
    maxHistoryItems: parsePositiveInt(env.AI_MAX_HISTORY_ITEMS, 20),
    maxHistoryItemChars: parsePositiveInt(env.AI_MAX_HISTORY_ITEM_CHARS, 8_000),
    maxTotalHistoryChars: parsePositiveInt(env.AI_MAX_TOTAL_HISTORY_CHARS, 24_000),
    maxTokensLimit: parsePositiveInt(env.AI_MAX_TOKENS_LIMIT, 4096),
    timeoutMs: parsePositiveInt(env.AI_REQUEST_TIMEOUT_MS, 45_000)
  };
}

/**
 * Enforces sliding-window per-actor rate limits:
 * - Authenticated users use `auth:<userId>` with authRateLimitPerMin
 * - Guests / unauthenticated callers use `guest:<guestId|ip>` with stricter guestRateLimitPerMin
 */
export function enforceAiRateLimit(req, limits = getAiGatewayLimits()) {
  const isAuthenticated = Boolean(req.user && !req.user.isGuest && req.user.id);
  const ipFallback = req.ip || req.socket?.remoteAddress || 'unknown';
  const actorKey = isAuthenticated
    ? `auth:${String(req.user.id)}`
    : `guest:${String(req.user?.id || ipFallback)}`;
  const maxRequests = isAuthenticated ? limits.authRateLimitPerMin : limits.guestRateLimitPerMin;

  const now = Date.now();
  const windowStart = now - limits.rateWindowMs;

  if (aiRateBuckets.size > MAX_RATE_BUCKET_KEYS) {
    for (const [key, timestamps] of aiRateBuckets.entries()) {
      if (!timestamps.some((ts) => ts > windowStart)) {
        aiRateBuckets.delete(key);
      }
    }
  }

  const recent = (aiRateBuckets.get(actorKey) || []).filter((ts) => ts > windowStart);
  if (recent.length >= maxRequests) {
    aiRateBuckets.set(actorKey, recent);
    const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + limits.rateWindowMs - now) / 1000));
    throw new AiGatewayGuardError(
      429,
      `AI rate limit exceeded (${maxRequests} requests/minute). Please retry in ${retryAfterSeconds}s.`,
      'AI_RATE_LIMITED',
      { retryAfterSeconds }
    );
  }

  recent.push(now);
  aiRateBuckets.set(actorKey, recent);
}

/**
 * Validates and normalizes POST /api/ai/generate inputs.
 */
export function validateAiGenerateInput(body, limits = getAiGatewayLimits()) {
  const {
    prompt,
    systemPrompt = 'You are Zunme AI, an expert agentic intelligence system.',
    model,
    temperature = 0.7,
    maxTokens = 2048,
    webSearch = false
  } = body || {};

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new AiGatewayGuardError(400, 'A valid text prompt is required.', 'AI_INVALID_PROMPT');
  }

  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length > limits.maxPromptChars) {
    throw new AiGatewayGuardError(
      413,
      `Prompt exceeds maximum allowed limit of ${limits.maxPromptChars} characters.`,
      'AI_INPUT_TOO_LARGE'
    );
  }

  if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
    throw new AiGatewayGuardError(400, 'systemPrompt must be a string.', 'AI_INVALID_SYSTEM_PROMPT');
  }

  const safeSystemPrompt = typeof systemPrompt === 'string'
    ? systemPrompt
    : 'You are Zunme AI, an expert agentic intelligence system.';

  if (safeSystemPrompt.length > limits.maxSystemPromptChars) {
    throw new AiGatewayGuardError(
      413,
      `systemPrompt exceeds maximum allowed limit of ${limits.maxSystemPromptChars} characters.`,
      'AI_INPUT_TOO_LARGE'
    );
  }

  const numTemp = Number(temperature);
  const clampedTemperature = Number.isFinite(numTemp)
    ? Math.min(2, Math.max(0, numTemp))
    : 0.7;

  const numTokens = Number(maxTokens);
  const clampedMaxTokens = Number.isFinite(numTokens) && numTokens > 0
    ? Math.min(limits.maxTokensLimit, Math.max(1, Math.floor(numTokens)))
    : Math.min(2048, limits.maxTokensLimit);

  return {
    prompt: trimmedPrompt,
    systemPrompt: safeSystemPrompt,
    model: typeof model === 'string' && model.trim() ? model.trim() : undefined,
    temperature: clampedTemperature,
    maxTokens: clampedMaxTokens,
    webSearch: Boolean(webSearch)
  };
}

/**
 * Validates chat message content & guest history size limits.
 */
export function validateChatMessageInput(body, limits = getAiGatewayLimits(), { requireContent = true } = {}) {
  const { content, history = [] } = body || {};

  if (requireContent) {
    if (!content || typeof content !== 'string' || !content.trim()) {
      throw new AiGatewayGuardError(400, 'Message content is required', 'AI_INVALID_CONTENT');
    }
    if (content.trim().length > limits.maxPromptChars) {
      throw new AiGatewayGuardError(
        413,
        `Message content exceeds maximum allowed limit of ${limits.maxPromptChars} characters.`,
        'AI_INPUT_TOO_LARGE'
      );
    }
  }

  if (history !== undefined) {
    if (!Array.isArray(history)) {
      throw new AiGatewayGuardError(400, 'history must be an array.', 'AI_INVALID_HISTORY');
    }
    if (history.length > limits.maxHistoryItems) {
      throw new AiGatewayGuardError(
        413,
        `Conversation history exceeds maximum of ${limits.maxHistoryItems} items.`,
        'AI_INPUT_TOO_LARGE'
      );
    }

    let totalHistoryChars = 0;
    for (const item of history) {
      const itemContent = typeof item?.content === 'string' ? item.content : '';
      if (itemContent.length > limits.maxHistoryItemChars) {
        throw new AiGatewayGuardError(
          413,
          `History item exceeds maximum allowed limit of ${limits.maxHistoryItemChars} characters.`,
          'AI_INPUT_TOO_LARGE'
        );
      }
      totalHistoryChars += itemContent.length;
    }

    if (totalHistoryChars > limits.maxTotalHistoryChars) {
      throw new AiGatewayGuardError(
        413,
        `Total history size exceeds maximum allowed limit of ${limits.maxTotalHistoryChars} characters.`,
        'AI_INPUT_TOO_LARGE'
      );
    }
  }
}

/**
 * Creates a server-side timeout + client-disconnect AbortController scope
 * with deterministic timer and listener cleanup.
 */
export function createTimeoutAbortScope({ res, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  let clientAborted = false;
  let cleaned = false;

  const onClose = () => {
    if (!res.writableEnded && !controller.signal.aborted) {
      clientAborted = true;
      controller.abort(new Error('Client closed connection'));
    }
  };

  res.on('close', onClose);

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      timedOut = true;
      controller.abort(new Error('AI request timed out'));
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    wasClientAborted: () => clientAborted,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      res.off('close', onClose);
    }
  };
}

/**
 * Normalizes upstream/guard errors into safe client responses without leaking internal URLs or secrets.
 */
export function classifyAiGatewayError(err, scope = null) {
  if (err instanceof AiGatewayGuardError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: err.message,
      retryAfterSeconds: err.retryAfterSeconds
    };
  }

  if (scope?.didTimeout?.()) {
    return {
      statusCode: 504,
      code: 'AI_UPSTREAM_TIMEOUT',
      message: 'AI request timed out. Please retry.'
    };
  }

  if (scope?.wasClientAborted?.() || err?.name === 'AbortError') {
    return {
      statusCode: 499,
      code: 'AI_REQUEST_CANCELLED',
      message: 'Generation was stopped by user.'
    };
  }

  return {
    statusCode: 502,
    code: 'AI_UPSTREAM_ERROR',
    message: 'AI provider request failed. Please retry.'
  };
}

export function clearAiRateLimitsForTest() {
  aiRateBuckets.clear();
  hourlyRateBuckets.clear();
}

/**
 * Enforces a separate 1-hour (3,600,000ms) sliding-window cap (single-process in-memory).
 */
export function enforceHourlyCap(req, { bucketPrefix, maxPerHour, code = 'HOURLY_CAP_EXCEEDED', label = 'requests' }) {
  const limit = parsePositiveInt(maxPerHour, 60);
  const isAuthenticated = Boolean(req.user && !req.user.isGuest && req.user.id);
  const ipFallback = req.ip || req.socket?.remoteAddress || 'unknown';
  const actorId = isAuthenticated ? `auth:${String(req.user.id)}` : `guest:${String(req.user?.id || ipFallback)}`;
  const key = `${bucketPrefix}:${actorId}`;

  const now = Date.now();
  const windowStart = now - HOURLY_WINDOW_MS;

  if (hourlyRateBuckets.size > MAX_RATE_BUCKET_KEYS) {
    for (const [k, timestamps] of hourlyRateBuckets.entries()) {
      if (!timestamps.some((ts) => ts > windowStart)) {
        hourlyRateBuckets.delete(k);
      }
    }
  }

  const recent = (hourlyRateBuckets.get(key) || []).filter((ts) => ts > windowStart);
  if (recent.length >= limit) {
    hourlyRateBuckets.set(key, recent);
    const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + HOURLY_WINDOW_MS - now) / 1000));
    throw new AiGatewayGuardError(
      429,
      `Hourly ${label} cap exceeded (${limit}/hour). Please retry in ${retryAfterSeconds}s.`,
      code,
      { retryAfterSeconds }
    );
  }

  recent.push(now);
  hourlyRateBuckets.set(key, recent);
}

/**
 * Injects server-controlled citation grounding instruction when enabled.
 */
export function applyStrictCitationGrounding(messages, enabled) {
  if (!enabled || !Array.isArray(messages)) return messages;
  const hasGrounding = messages.some(
    (m) => m?.role === 'system' && typeof m.content === 'string' && m.content.includes('STRICT CITATION GROUNDING POLICY')
  );
  if (hasGrounding) return messages;
  return [{ role: 'system', content: STRICT_CITATION_INSTRUCTION }, ...messages];
}
