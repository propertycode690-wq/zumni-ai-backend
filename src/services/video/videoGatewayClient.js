import { config } from '../../config/index.js';

/**
 * Internal HTTP client for the MP-02 Python FastAPI Video AI Engine.
 * Authenticates server-to-server requests with X-Internal-Key (never exposed to browser clients).
 */
export class VideoGatewayError extends Error {
  constructor(message, statusCode = 502, details = null) {
    super(message);
    this.name = 'VideoGatewayError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

function getGatewayConfig() {
  return {
    baseUrl: (process.env.VIDEO_ENGINE_URL || config.video?.gatewayUrl || 'http://127.0.0.1:8100').replace(/\/+$/, ''),
    internalKey: (process.env.VIDEO_ENGINE_INTERNAL_KEY || config.video?.internalKey || '').trim(),
    timeoutMs: config.video?.requestTimeoutMs || 15000
  };
}

async function gatewayFetch(path, options = {}) {
  const { baseUrl, internalKey, timeoutMs } = getGatewayConfig();
  const requiresAuth = options.requireInternalKey !== false;

  if (requiresAuth && !internalKey) {
    throw new VideoGatewayError(
      'Video AI Engine internal key is not configured on the backend (VIDEO_ENGINE_INTERNAL_KEY).',
      503
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || timeoutMs);

  const headers = {
    ...(options.headers || {})
  };
  if (requiresAuth) {
    headers['X-Internal-Key'] = internalKey;
  }

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      signal: controller.signal
    });

    const contentType = res.headers.get('content-type') || '';
    if (options.rawResponse) {
      if (!res.ok) {
        const text = await res.text();
        throw new VideoGatewayError(
          `Video AI Engine error (${res.status}): ${text || res.statusText}`,
          res.status
        );
      }
      return res;
    }

    let data = null;
    if (contentType.includes('application/json')) {
      data = await res.json();
    } else {
      const txt = await res.text();
      data = { detail: txt };
    }

    if (!res.ok) {
      const msg = data?.detail || data?.error || data?.message || `Video AI Engine returned HTTP ${res.status}`;
      throw new VideoGatewayError(
        typeof msg === 'string' ? msg : JSON.stringify(msg),
        res.status,
        data
      );
    }

    return data;
  } catch (err) {
    if (err instanceof VideoGatewayError) throw err;
    if (err?.name === 'AbortError') {
      throw new VideoGatewayError('Video AI Engine request timed out.', 504);
    }
    throw new VideoGatewayError(
      `Video AI Engine gateway is unreachable (${err?.code || 'connection refused'}). Ensure the FastAPI service is running.`,
      503
    );
  } finally {
    clearTimeout(timer);
  }
}

export const VideoGatewayClient = {
  async getHealth() {
    return gatewayFetch('/health', { requireInternalKey: false, timeoutMs: 4000 });
  },

  async getGpuHealth() {
    return gatewayFetch('/health/gpu', { timeoutMs: 4000 });
  },

  async getModelsHealth() {
    return gatewayFetch('/health/models', { timeoutMs: 4000 });
  },

  async uploadSourceImage(buffer, filename, mimeType) {
    const formData = new FormData();
    const blob = new Blob([buffer], { type: mimeType || 'image/png' });
    formData.append('file', blob, filename || 'source.png');
    return gatewayFetch('/v1/storage/source-images', {
      method: 'POST',
      body: formData,
      timeoutMs: 30000
    });
  },

  async submitT2VJob(payload) {
    return gatewayFetch('/v1/jobs/t2v', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  },

  async submitI2VJob(payload) {
    return gatewayFetch('/v1/jobs/i2v', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  },

  async getJobStatus(jobId) {
    return gatewayFetch(`/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      timeoutMs: 8000
    });
  },

  async cancelJob(jobId) {
    return gatewayFetch(`/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      timeoutMs: 8000
    });
  },

  async fetchStoredAssetBuffer(storageKey) {
    const cleanKey = String(storageKey || '').replace(/^\/+/, '');
    const res = await gatewayFetch(`/v1/storage/assets/${cleanKey}`, {
      method: 'GET',
      rawResponse: true,
      timeoutMs: 60000
    });
    const arr = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arr),
      contentType: res.headers.get('content-type') || 'video/mp4'
    };
  },

  async uploadVideoAssetToEngine(buffer, filename, mimeType, prefix = 'uploads/videos') {
    const formData = new FormData();
    const blob = new Blob([buffer], { type: mimeType || 'video/mp4' });
    formData.append('file', blob, filename || 'video.mp4');
    formData.append('prefix', prefix);
    return gatewayFetch('/v1/storage/upload', {
      method: 'POST',
      body: formData,
      timeoutMs: 60000
    });
  },

  async deleteStoredAsset(storageKey) {
    const cleanKey = String(storageKey || '').replace(/^\/+/, '');
    return gatewayFetch(`/v1/storage/assets/${cleanKey}`, {
      method: 'DELETE',
      timeoutMs: 10000
    });
  },

  async processExport({
    fileBuffer = null,
    filename = 'source.mp4',
    mimeType = 'video/mp4',
    sourceStorageKey = null,
    trimStartSec = 0,
    trimEndSec = null,
    resolution = '480p',
    aspectRatio = '16:9',
    fps = 24
  }) {
    const formData = new FormData();
    if (fileBuffer) {
      formData.append('file', new Blob([fileBuffer], { type: mimeType }), filename);
    } else if (sourceStorageKey) {
      formData.append('source_storage_key', sourceStorageKey);
    }
    formData.append('trim_start_sec', String(trimStartSec ?? 0));
    if (trimEndSec !== null && trimEndSec !== undefined) {
      formData.append('trim_end_sec', String(trimEndSec));
    }
    formData.append('resolution', resolution);
    formData.append('aspect_ratio', aspectRatio);
    formData.append('fps', String(fps));

    return gatewayFetch('/v1/process/export', {
      method: 'POST',
      body: formData,
      timeoutMs: 300000
    });
  }
};
