import crypto from 'crypto';
import fs from 'fs/promises';
import { getPrisma } from '../db/prisma.js';

export class ConversationService {
  /**
   * List all conversations for a user, ordered by updated_at descending.
   */
  static async listConversations(userId = 'user_default') {
    const prisma = getPrisma();
    const convs = await prisma.conversations.findMany({
      where: { user_id: userId },
      select: {
        id: true,
        title: true,
        model: true,
        created_at: true,
        updated_at: true,
        messages: {
          select: { content: true },
          orderBy: { created_at: 'desc' },
          take: 1
        },
        _count: {
          select: { messages: true }
        }
      },
      orderBy: { updated_at: 'desc' }
    });
    return convs.map((c) => ({
      id: c.id,
      title: c.title,
      model: c.model,
      created_at: c.created_at,
      updated_at: c.updated_at,
      last_message: c.messages[0]?.content ?? null,
      message_count: c._count.messages
    }));
  }

  /**
   * Get single conversation with all its messages and attachments.
   */
  static async getConversationById(id, userId = 'user_default') {
    const prisma = getPrisma();
    const conv = await prisma.conversations.findFirst({
      where: { id, user_id: userId },
      select: { id: true, user_id: true, title: true, model: true, created_at: true, updated_at: true }
    });

    if (!conv) {
      return null;
    }

    // Fetch messages
    const msgRows = await prisma.messages.findMany({
      where: { conversation_id: id },
      select: { id: true, role: true, content: true, status: true, model: true, tokens_used: true, created_at: true },
      orderBy: { created_at: 'asc' }
    });

    // Fetch attachments for this conversation
    const attRows = await prisma.attachments.findMany({
      where: { conversation_id: id },
      select: { id: true, message_id: true, filename: true, original_name: true, mime_type: true, file_size: true, created_at: true }
    });

    // Map attachments to messages
    const attachmentsByMessageId = {};
    for (const att of attRows) {
      if (att.message_id) {
        if (!attachmentsByMessageId[att.message_id]) {
          attachmentsByMessageId[att.message_id] = [];
        }
        attachmentsByMessageId[att.message_id].push({
          ...att,
          url: `/api/attachments/${att.id}/file`
        });
      }
    }

    const messages = msgRows.map((m) => ({
      ...m,
      attachments: attachmentsByMessageId[m.id] || []
    }));

    return {
      ...conv,
      messages
    };
  }

  /**
   * Create a new conversation.
   */
  static async createConversation({ id, userId = 'user_default', title = 'New Conversation', model = 'kiaan-ultra' }) {
    const prisma = getPrisma();
    const convId = id || crypto.randomUUID();

    await prisma.conversations.create({
      data: { id: convId, user_id: userId, title, model }
    });

    return {
      id: convId,
      user_id: userId,
      title,
      model,
      messages: []
    };
  }

  /**
   * Rename an existing conversation.
   */
  static async renameConversation(id, userId = 'user_default', newTitle) {
    if (!newTitle || !newTitle.trim()) {
      throw new Error('Title cannot be empty');
    }
    const prisma = getPrisma();
    const result = await prisma.conversations.updateMany({
      where: { id, user_id: userId },
      data: { title: newTitle.trim(), updated_at: new Date() }
    });

    if (result.count === 0) {
      throw new Error('Conversation not found or unauthorized');
    }

    return { id, title: newTitle.trim() };
  }

  /**
   * Delete a conversation, cascading DB records and cleaning up disk files.
   */
  static async deleteConversation(id, userId = 'user_default') {
    const prisma = getPrisma();

    // Verify ownership and get attachments to clean up from filesystem
    const attRows = await prisma.attachments.findMany({
      where: {
        conversation_id: id,
        conversations: { user_id: userId }
      },
      select: { storage_path: true }
    });

    // Delete conversation from DB (cascades to messages, attachments, feedback)
    const result = await prisma.conversations.deleteMany({
      where: { id, user_id: userId }
    });

    if (result.count === 0) {
      throw new Error('Conversation not found or unauthorized');
    }

    // Clean up physical files from disk asynchronously
    for (const att of attRows) {
      try {
        await fs.unlink(att.storage_path);
      } catch (err) {
        // Ignore file cleanup error if already removed
      }
    }

    return { success: true, id };
  }

  /**
   * Clear all messages in a conversation.
   */
  static async clearMessages(id, userId = 'user_default') {
    const prisma = getPrisma();

    // Verify ownership
    const conv = await prisma.conversations.findFirst({
      where: { id, user_id: userId },
      select: { id: true }
    });

    if (!conv) {
      throw new Error('Conversation not found or unauthorized');
    }

    // Clean up attachments
    const attRows = await prisma.attachments.findMany({
      where: { conversation_id: id },
      select: { storage_path: true }
    });
    for (const att of attRows) {
      try {
        await fs.unlink(att.storage_path);
      } catch {}
    }

    await prisma.messages.deleteMany({ where: { conversation_id: id } });
    await prisma.conversations.update({
      where: { id },
      data: { updated_at: new Date() }
    });

    return { success: true, conversationId: id };
  }
}

