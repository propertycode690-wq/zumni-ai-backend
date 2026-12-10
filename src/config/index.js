import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function parseDatabaseUrl(rawUrl) {
  if (!rawUrl) return {};
  try {
    const parsed = new URL(rawUrl.trim());
    return {
      host: parsed.hostname || undefined,
      port: parsed.port ? parseInt(parsed.port, 10) : undefined,
      user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      database: parsed.pathname ? parsed.pathname.replace(/^\//, '') || undefined : undefined
    };
  } catch {
    return {};
  }
}

const DEV_CORS_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:4174',
  'http://127.0.0.1:4174'
];

export function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string') return '';
  const trimmed = rawOrigin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '*') return '';
  return trimmed;
}

export function getCorsAllowedOrigins(env = process.env) {
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const isProd = nodeEnv === 'production';
  const origins = new Set();

  const frontendUrl = normalizeOrigin(env.FRONTEND_URL);
  if (frontendUrl) {
    origins.add(frontendUrl);
  }

  if (typeof env.CORS_ALLOWED_ORIGINS === 'string' && env.CORS_ALLOWED_ORIGINS.trim()) {
    for (const part of env.CORS_ALLOWED_ORIGINS.split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) origins.add(normalized);
    }
  }

  if (!isProd) {
    for (const devOrigin of DEV_CORS_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  return Array.from(origins);
}

const dbUrlConfig = parseDatabaseUrl(process.env.DATABASE_URL || process.env.MYSQL_URL);

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '5000', 10),
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  corsAllowedOrigins: getCorsAllowedOrigins(process.env),
  auth: {
    jwtSecret: process.env.JWT_SECRET ? process.env.JWT_SECRET.trim() : '',
    enableDemoPersonaLogin: process.env.ENABLE_DEMO_PERSONA_LOGIN === 'true'
  },
  db: {
    host: process.env.DB_HOST || dbUrlConfig.host || process.env.MYSQLHOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || dbUrlConfig.port || process.env.MYSQLPORT || '3306', 10),
    user: process.env.DB_USER || dbUrlConfig.user || process.env.MYSQLUSER || 'root',
    password: process.env.DB_PASSWORD || dbUrlConfig.password || process.env.MYSQLPASSWORD || '',
    database: process.env.DB_NAME || dbUrlConfig.database || process.env.MYSQLDATABASE || 'ai-jonny',
    connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT || '10', 10)
  },
  ai: {
    provider: process.env.AI_PROVIDER || 'ollama',
    ollamaBaseUrl: process.env.OLLAMA_BASE_URL ? process.env.OLLAMA_BASE_URL.trim() : '',
    ollamaDefaultModel: process.env.OLLAMA_DEFAULT_MODEL || 'gemma3:4b',
    ollamaToolModel: process.env.OLLAMA_TOOL_MODEL || 'qwen2.5:3b',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    openaiBaseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    openaiDefaultModel: process.env.OPENAI_DEFAULT_MODEL || 'gpt-4o-mini',
    grokApiKey: process.env.GROK_API_KEY || '',
    grokBaseUrl: process.env.GROK_BASE_URL || 'https://api.x.ai/v1',
    grokDefaultModel: process.env.GROK_DEFAULT_MODEL || 'grok-4.20-0309-non-reasoning'
  },
  wordProcessorAi: {
    enabled: process.env.WP_AI_ENABLED !== 'false',
    provider: (process.env.WP_AI_PROVIDER || 'openai').trim().toLowerCase(),
    model: (process.env.WP_AI_MODEL || '').trim(),
    maxInputChars: parseInt(process.env.WP_AI_MAX_INPUT_CHARS || '40000', 10),
    maxTokens: parseInt(process.env.WP_AI_MAX_TOKENS || '2048', 10),
    timeoutMs: parseInt(process.env.WP_AI_TIMEOUT_MS || '45000', 10),
    rateLimitPerMin: parseInt(process.env.WP_AI_RATE_LIMIT_PER_MIN || '20', 10)
  },
  tavily: {
    apiKey: process.env.TAVILY_API_KEY || '',
    enabled: process.env.TAVILY_SEARCH_ENABLED === 'true'
  },
  redis: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
    enabled: process.env.AI_QUEUE_ENABLED === 'true',
    concurrency: parseInt(process.env.AI_QUEUE_CONCURRENCY || '1', 10),
    attempts: parseInt(process.env.AI_QUEUE_ATTEMPTS || '2', 10),
    backoffDelay: parseInt(process.env.AI_QUEUE_BACKOFF || '3000', 10)
  },
  upload: {
    dir: path.resolve(__dirname, '../../', process.env.UPLOAD_DIR || 'uploads'),
    maxFileSizeMb: parseInt(process.env.MAX_FILE_SIZE_MB || '25', 10)
  },
  rag: {
    enabled: process.env.RAG_ENABLED !== 'false',
    embeddingProvider: process.env.RAG_EMBEDDING_PROVIDER || 'ollama',
    embeddingModel: process.env.RAG_EMBEDDING_MODEL || 'nomic-embed-text',
    embeddingDim: parseInt(process.env.RAG_EMBEDDING_DIM || '768', 10),
    qdrantUrl: process.env.QDRANT_URL || 'http://127.0.0.1:6333',
    qdrantApiKey: process.env.QDRANT_API_KEY || undefined,
    qdrantCollection: process.env.QDRANT_COLLECTION || 'crm_nergy_knowledge',
    topK: parseInt(process.env.RAG_TOP_K || '4', 10),
    scoreThreshold: parseFloat(process.env.RAG_SCORE_THRESHOLD || '0.50')
  },
  comfyUI: {
    baseUrl: process.env.COMFYUI_URL || 'http://127.0.0.1:8188',
    enabled: process.env.COMFYUI_ENABLED !== 'false',
    defaultModel: process.env.SD_MODEL_NAME || 'v1-5-pruned-emaonly.safetensors',
    concurrency: parseInt(process.env.IMAGE_QUEUE_CONCURRENCY || '1', 10),
    steps: parseInt(process.env.SD_STEPS || '20', 10),
    cfg: parseFloat(process.env.SD_CFG || '7.0'),
    sampler: process.env.SD_SAMPLER || 'euler_ancestral',
    scheduler: process.env.SD_SCHEDULER || 'normal',
    width: parseInt(process.env.SD_WIDTH || '512', 10),
    height: parseInt(process.env.SD_HEIGHT || '512', 10)
  },
  video: {
    gatewayUrl: (process.env.VIDEO_ENGINE_URL || 'http://127.0.0.1:8100').replace(/\/+$/, ''),
    internalKey: (process.env.VIDEO_ENGINE_INTERNAL_KEY || '').trim(),
    requestTimeoutMs: parseInt(process.env.VIDEO_GATEWAY_TIMEOUT_MS || '15000', 10),
    maxVideoUploadMb: parseInt(process.env.VIDEO_UPLOAD_MAX_MB || '250', 10),
    maxSourceImageMb: parseInt(process.env.VIDEO_IMAGE_MAX_MB || '20', 10),
    storageProvider: (process.env.VIDEO_STORAGE_PROVIDER || 'local').toLowerCase(),
    ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
    streamTokenTtlSeconds: parseInt(process.env.VIDEO_STREAM_TOKEN_TTL_SECONDS || '900', 10)
  }
};
