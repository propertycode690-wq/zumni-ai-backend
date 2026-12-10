import { getAiProvider } from '../ai/index.js';

export const SOCIAL_PLATFORM_LIMITS = {
  instagram: { label: 'Instagram', maxChars: 2200, maxHashtags: 12 },
  facebook: { label: 'Facebook', maxChars: 63206, maxHashtags: 5 },
  linkedin: { label: 'LinkedIn', maxChars: 3000, maxHashtags: 5 },
  twitter: { label: 'X (Twitter)', maxChars: 280, maxHashtags: 3 },
  youtube: { label: 'YouTube', maxChars: 5000, maxHashtags: 5 },
  tiktok: { label: 'TikTok', maxChars: 2200, maxHashtags: 6 }
};

export const VALID_TONES = ['professional', 'friendly', 'creative', 'promotional'];
export const VALID_LENGTHS = ['short', 'medium', 'long'];
export const VALID_MODES = ['captions', 'hashtags', 'full_post'];

// Simple per-user sliding-window rate limiter (max 20 AI social generations per minute)
const rateLimitBuckets = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 20;

export function checkSocialAiRateLimit(userId) {
  const now = Date.now();
  const timestamps = (rateLimitBuckets.get(userId) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT_MAX) {
    return false;
  }
  timestamps.push(now);
  rateLimitBuckets.set(userId, timestamps);
  return true;
}

export function normalizeHashtags(rawTags = [], maxCount = 12) {
  const seen = new Set();
  const result = [];
  for (const tag of rawTags) {
    if (typeof tag !== 'string') continue;
    const cleaned = tag
      .trim()
      .replace(/^#+/, '')
      .replace(/[^a-zA-Z0-9_]/g, '');
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(`#${cleaned}`);
    if (result.length >= maxCount) break;
  }
  return result;
}

function extractJsonPayload(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  }
  return JSON.parse(candidate);
}

export async function generateSocialContent({
  mode = 'full_post',
  topic,
  description = '',
  targetAudience = '',
  platform = 'instagram',
  tone = 'professional',
  length = 'medium',
  objective = 'Engagement',
  timeoutMs = 30_000
}) {
  const safeMode = VALID_MODES.includes(mode) ? mode : 'full_post';
  const safePlatform = SOCIAL_PLATFORM_LIMITS[platform] ? platform : 'instagram';
  const platformSpec = SOCIAL_PLATFORM_LIMITS[safePlatform];
  const safeTone = VALID_TONES.includes(String(tone).toLowerCase()) ? String(tone).toLowerCase() : 'professional';
  const safeLength = VALID_LENGTHS.includes(String(length).toLowerCase()) ? String(length).toLowerCase() : 'medium';

  const lengthGuidance =
    safeLength === 'short'
      ? '1-2 concise sentences (under 140 characters if possible)'
      : safeLength === 'long'
        ? 'detailed multi-paragraph post with strong hook and storytelling'
        : '2-4 engaging sentences';

  const systemPrompt = [
    'You are an expert Social Media Strategist and Copywriter.',
    'Always respond with valid JSON ONLY (no markdown prose outside JSON).',
    `Target platform: ${platformSpec.label} (strict max ${platformSpec.maxChars} characters, max ${platformSpec.maxHashtags} hashtags).`,
    'Do not invent fake statistics or claim real-time trending hashtag popularity.'
  ].join(' ');

  let userPrompt = '';
  if (safeMode === 'captions') {
    userPrompt = `Generate 3 distinct ${safeTone} social media caption variations (${lengthGuidance}) for ${platformSpec.label}.
Topic: ${topic}
Description: ${description || 'N/A'}
Return JSON in this exact shape:
{"captions": ["caption 1", "caption 2", "caption 3"]}`;
  } else if (safeMode === 'hashtags') {
    userPrompt = `Generate ${platformSpec.maxHashtags} relevant, non-duplicate hashtags for ${platformSpec.label} based on this topic.
Topic: ${topic}
Description: ${description || 'N/A'}
Return JSON in this exact shape:
{"hashtags": ["#TagOne", "#TagTwo"]}`;
  } else {
    userPrompt = `Create a complete ${safeTone} social media post (${lengthGuidance}) for ${platformSpec.label}.
Topic: ${topic}
Description: ${description || 'N/A'}
Target Audience: ${targetAudience || 'General audience'}
Content Objective: ${objective || 'Engagement'}
Return JSON in this exact shape:
{
  "title": "short internal campaign title",
  "caption": "primary post caption without hashtags",
  "captions": ["variation 1", "variation 2", "variation 3"],
  "hashtags": ["#Tag1", "#Tag2"],
  "callToAction": "clear call to action"
}`;
  }

  const provider = getAiProvider();
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error(`AI generation timed out after ${timeoutMs / 1000}s.`)), timeoutMs)
  );

  const rawResponse = await Promise.race([
    provider.generateResponse({
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      stream: false
    }),
    timeoutPromise
  ]);

  const rawText = typeof rawResponse === 'string' ? rawResponse : (rawResponse?.content || '');
  if (!rawText.trim()) {
    throw new Error('AI provider returned an empty response.');
  }

  const parsed = extractJsonPayload(rawText);

  const captions = Array.isArray(parsed.captions)
    ? parsed.captions.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  const primaryCaption = typeof parsed.caption === 'string' && parsed.caption.trim()
    ? parsed.caption.trim()
    : (captions[0] || '');

  const hashtags = normalizeHashtags(
    Array.isArray(parsed.hashtags) ? parsed.hashtags : [],
    platformSpec.maxHashtags
  );

  return {
    provider: provider.name,
    mode: safeMode,
    platform: safePlatform,
    platformMaxChars: platformSpec.maxChars,
    tone: safeTone,
    length: safeLength,
    title: typeof parsed.title === 'string' ? parsed.title.trim() : '',
    caption: primaryCaption,
    captions: captions.length > 0 ? captions : (primaryCaption ? [primaryCaption] : []),
    hashtags,
    callToAction: typeof parsed.callToAction === 'string' ? parsed.callToAction.trim() : ''
  };
}
