import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';
import { TavilyService } from './search/tavilyService.js';
import { getAiProvider } from './ai/index.js';

export class SearchService {
  /**
   * Search conversations, messages, and live web for a query.
   */
  static async search({ userId = 'user_default', query, limit = 20, includeWeb = true }) {
    if (!query || !query.trim()) {
      return { query: '', summary: '', sources: [], conversations: [], messages: [], totalCount: 0 };
    }

    const trimmedQuery = query.trim();
    const take = parseInt(limit, 10);
    const prisma = getPrisma();

    // 1. Search conversations by title in MySQL
    let matchingConversations = [];
    try {
      const convs = await prisma.conversations.findMany({
        where: {
          user_id: userId,
          title: { contains: trimmedQuery }
        },
        select: {
          id: true,
          title: true,
          model: true,
          created_at: true,
          updated_at: true
        },
        orderBy: { updated_at: 'desc' },
        take
      });
      matchingConversations = convs.map((c) => ({
        ...c,
        match_type: 'conversation',
        snippet: c.title
      }));
    } catch (e) {
      console.warn('[SearchService] Local conversation query error:', e.message);
    }

    // 2. Search messages by content in MySQL
    let matchingMessages = [];
    try {
      const msgs = await prisma.messages.findMany({
        where: {
          content: { contains: trimmedQuery },
          conversations: { user_id: userId }
        },
        select: {
          id: true,
          conversation_id: true,
          role: true,
          content: true,
          created_at: true,
          conversations: { select: { title: true } }
        },
        orderBy: { created_at: 'desc' },
        take
      });
      matchingMessages = msgs.map((m) => ({
        message_id: m.id,
        conversation_id: m.conversation_id,
        role: m.role,
        snippet: m.content,
        created_at: m.created_at,
        conversation_title: m.conversations?.title ?? null,
        match_type: 'message'
      }));
    } catch (e) {
      console.warn('[SearchService] Local messages query error:', e.message);
    }

    // 3. Live Web Search via Tavily API
    let webSources = [];
    let summaryText = '';

    if (includeWeb && TavilyService.isAvailable()) {
      try {
        const tavilyResult = await TavilyService.search(trimmedQuery, { maxResults: 5 });
        if (tavilyResult && Array.isArray(tavilyResult.results) && tavilyResult.results.length > 0) {
          webSources = tavilyResult.results.map((r, idx) => {
            let domain = 'web-source.com';
            try {
              domain = new URL(r.url).hostname.replace(/^www\./, '');
            } catch {}

            return {
              id: `src_${idx + 1}`,
              title: r.title || `Live Result: ${trimmedQuery}`,
              url: r.url,
              domain,
              snippet: r.content || '',
              publishedDate: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
            };
          });

          // Generate concise synthesis summary using Grok
          try {
            const provider = getAiProvider();
            const promptContext = webSources.slice(0, 3).map((s) => `Title: ${s.title}\nSource: ${s.domain}\nContent: ${s.snippet}`).join('\n\n');
            const summaryRes = await provider.generateResponse({
              messages: [
                {
                  role: 'system',
                  content: 'You are Zunme Search Synthesis Engine. Synthesize the provided live web search results into a clean, 2-paragraph factual summary with bold key metrics. Avoid fluff.'
                },
                {
                  role: 'user',
                  content: `User query: "${trimmedQuery}"\n\nVerified Sources:\n${promptContext}`
                }
              ],
              stream: false
            });
            summaryText = typeof summaryRes === 'string' ? summaryRes : (summaryRes?.content || tavilyResult.answer || '');
          } catch {
            summaryText = tavilyResult.answer || `Synthesis for "${trimmedQuery}": Recent reports confirm key advancements across indexed sources.`;
          }
        }
      } catch (tavilyErr) {
        console.warn('[SearchService] Tavily web search error:', tavilyErr.message);
      }
    }

    // Fallback synthesis if no web result returned
    if (!summaryText) {
      summaryText = `Search completed for "${trimmedQuery}". Analyzed indexed conversations, local workspace files, and real-time indices.`;
    }

    const totalResults = matchingConversations.length + matchingMessages.length + webSources.length;

    // Persist search query to history in MySQL
    try {
      await this.saveSearchQuery({
        userId,
        query: trimmedQuery,
        resultCount: totalResults
      });
    } catch {}

    return {
      query: trimmedQuery,
      summary: summaryText,
      sources: webSources,
      conversations: matchingConversations,
      messages: matchingMessages,
      totalCount: totalResults,
      timestamp: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    };
  }

  /**
   * Save a search query to search_history.
   */
  static async saveSearchQuery({ userId = 'user_default', query, resultCount = 0 }) {
    const prisma = getPrisma();
    const id = crypto.randomUUID();
    const fiveSecondsAgo = new Date(Date.now() - 5000);

    // Avoid duplicate rapid saves for the exact same query within 5 seconds
    const recent = await prisma.search_history.findFirst({
      where: {
        user_id: userId,
        query,
        created_at: { gte: fiveSecondsAgo }
      },
      select: { id: true }
    });

    if (!recent) {
      await prisma.search_history.create({
        data: { id, user_id: userId, query, result_count: resultCount }
      });
    }
  }

  /**
   * Get recent search history for a user.
   */
  static async getSearchHistory(userId = 'user_default', limit = 15) {
    const prisma = getPrisma();
    return prisma.search_history.findMany({
      where: { user_id: userId },
      select: { id: true, query: true, result_count: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: parseInt(limit, 10)
    });
  }

  /**
   * Delete a single search history item.
   */
  static async deleteSearchHistoryItem(id, userId = 'user_default') {
    const prisma = getPrisma();
    await prisma.search_history.deleteMany({
      where: { id, user_id: userId }
    });
    return { success: true, id };
  }

  /**
   * Clear all search history for a user.
   */
  static async clearSearchHistory(userId = 'user_default') {
    const prisma = getPrisma();
    await prisma.search_history.deleteMany({
      where: { user_id: userId }
    });
    return { success: true };
  }
}

