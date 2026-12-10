import { AiProviderInterface } from './aiProviderInterface.js';

export class OpenAiProvider extends AiProviderInterface {
  constructor(config = {}) {
    super('openai');
    this.apiKey = config.openaiApiKey || process.env.OPENAI_API_KEY || '';
    this.baseUrl = (config.openaiBaseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.defaultModel = config.openaiDefaultModel || process.env.OPENAI_DEFAULT_MODEL || 'gpt-4o-mini';
  }

  async checkAvailability() {
    if (!this.apiKey) {
      return {
        available: false,
        provider: this.name,
        models: [],
        error: 'OpenAI API key is missing. Set OPENAI_API_KEY in backend/.env'
      };
    }

    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` }
      });
      if (!res.ok) {
        return {
          available: false,
          provider: this.name,
          models: [],
          error: `OpenAI returned status ${res.status}`
        };
      }
      return {
        available: true,
        provider: this.name,
        models: [
          { id: 'gpt-4o-mini', name: 'GPT-4o Mini', tag: 'Fast' },
          { id: 'gpt-4o', name: 'GPT-4o', tag: 'Smart' }
        ]
      };
    } catch (err) {
      return {
        available: false,
        provider: this.name,
        models: [],
        error: `OpenAI check failed: ${err.message}`
      };
    }
  }

  async generateResponse({ model, messages, stream = false, onChunk, signal, temperature, maxTokens }) {
    if (!this.apiKey) {
      throw new Error('OpenAI API key is not configured. Add OPENAI_API_KEY to backend/.env');
    }

    const selectedModel = model || this.defaultModel;
    const formattedMessages = messages.map((m) => ({
      role: m.role,
      content: m.content
    }));

    const requestBody = {
      model: selectedModel,
      messages: formattedMessages,
      stream
    };
    if (typeof temperature === 'number' && Number.isFinite(temperature)) {
      requestBody.temperature = temperature;
    }
    if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
      requestBody.max_tokens = Math.floor(maxTokens);
    }

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify(requestBody),
      signal
    });

    if (!response.ok) {
      let errMsg = `OpenAI API error ${response.status}`;
      try {
        const errJson = await response.json();
        if (errJson?.error?.message) {
          errMsg = `OpenAI API error ${response.status}: ${String(errJson.error.message).slice(0, 240)}`;
        }
      } catch {
        const errText = await response.text().catch(() => '');
        if (errText) errMsg = `OpenAI API error ${response.status}: ${errText.slice(0, 240)}`;
      }
      const err = new Error(errMsg);
      err.status = response.status;
      throw err;
    }

    if (stream && onChunk) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let fullContent = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const dataStr = trimmed.slice(6);
          if (dataStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(dataStr);
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              fullContent += delta;
              onChunk(delta);
            }
          } catch {
            // Ignore partial JSON
          }
        }
      }

      return { content: fullContent, model: selectedModel };
    } else {
      const data = await response.json();
      return {
        content: data.choices?.[0]?.message?.content || '',
        model: selectedModel,
        tokensUsed: data.usage?.total_tokens || 0
      };
    }
  }
}

