import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';

export class MessageService {
  /**
   * Save a user message.
   */
  static async saveUserMessage({ id, conversationId, content, model = null }) {
    if (!content || !content.trim()) {
      throw new Error('Message content cannot be empty');
    }
    const prisma = getPrisma();
    const messageId = id || crypto.randomUUID();

    const created = await prisma.messages.create({
      data: {
        id: messageId,
        conversation_id: conversationId,
        role: 'user',
        content: content.trim(),
        status: 'completed',
        model
      }
    });

    // Update conversation timestamp
    await prisma.conversations.update({
      where: { id: conversationId },
      data: { updated_at: new Date() }
    });

    return created;
  }

  /**
   * Save an assistant message.
   */
  static async saveAssistantMessage({ id, conversationId, content, status = 'completed', model = null, tokensUsed = 0 }) {
    const prisma = getPrisma();
    const messageId = id || crypto.randomUUID();

    const created = await prisma.messages.create({
      data: {
        id: messageId,
        conversation_id: conversationId,
        role: 'assistant',
        content: content || '',
        status,
        model,
        tokens_used: tokensUsed
      }
    });

    // Update conversation timestamp
    await prisma.conversations.update({
      where: { id: conversationId },
      data: { updated_at: new Date() }
    });

    return created;
  }

  /**
   * Update message content and status (for streaming or failures).
   */
  static async updateMessage(id, { content, status, tokensUsed }) {
    const prisma = getPrisma();
    const data = {};

    if (content !== undefined) data.content = content;
    if (status !== undefined) data.status = status;
    if (tokensUsed !== undefined) data.tokens_used = tokensUsed;

    if (Object.keys(data).length === 0) return null;

    return prisma.messages.update({
      where: { id },
      data
    });
  }

  /**
   * Build bounded context window (recent messages) for AI generation.
   * Prevents token exhaustion and strictly filters out stopped/cancelled turns.
   */
  static async buildConversationContext(conversationId, limit = 10) {
    const prisma = getPrisma();
    const rows = await prisma.messages.findMany({
      where: { conversation_id: conversationId },
      select: { id: true, role: true, content: true, status: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: limit
    });

    // Return in chronological order
    if (!rows || rows.length === 0) return [];
    const chronological = rows.reverse();

    const context = [];
    for (let i = 0; i < chronological.length; i++) {
      const msg = chronological[i];
      const isLast = i === chronological.length - 1;

      if (isLast) {
        context.push({
          role: msg.role === 'assistant' ? 'assistant' : 'user',
          content: msg.content
        });
        continue;
      }

      if (msg.role === 'user') {
        const nextMsg = chronological[i + 1];
        if (nextMsg && nextMsg.role === 'assistant') {
          // If the previous response was stopped, cancelled, or aborted, completely discard this turn
          // so the model never answers the old aborted prompt!
          const isAborted =
            nextMsg.status === 'cancelled' ||
            nextMsg.status === 'failed' ||
            msg.status === 'cancelled' ||
            (nextMsg.content && nextMsg.content.includes('Generation was stopped by user'));

          if (isAborted) {
            i++; // Skip assistant message
            continue;
          }

          if (nextMsg.status === 'completed' && nextMsg.content && nextMsg.content.trim()) {
            context.push({ role: 'user', content: msg.content });
            context.push({ role: 'assistant', content: nextMsg.content });
            i++; // Skip assistant message as it is already paired
          }
        }
      }
    }

    return context.slice(-limit);
  }

  /**
   * List messages with pagination.
   */
  static async listMessages(conversationId, { limit = 50, offset = 0 } = {}) {
    const prisma = getPrisma();
    return prisma.messages.findMany({
      where: { conversation_id: conversationId },
      select: {
        id: true,
        conversation_id: true,
        role: true,
        content: true,
        status: true,
        model: true,
        tokens_used: true,
        created_at: true
      },
      orderBy: { created_at: 'desc' },
      take: parseInt(limit, 10),
      skip: parseInt(offset, 10)
    });
  }
}
