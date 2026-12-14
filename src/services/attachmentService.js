import crypto from 'crypto';
import fs from 'fs/promises';
import { getPrisma } from '../db/prisma.js';

export class AttachmentService {
  static serializeAttachment(row, idOverride = null) {
    if (!row) return null;
    const attId = idOverride || row.id;
    return {
      ...row,
      file_size: typeof row.file_size === 'bigint' ? row.file_size.toString() : row.file_size,
      url: `/api/attachments/${attId}/file`
    };
  }

  /**
   * Save uploaded file record to database.
   */
  static async saveAttachment({
    id,
    conversationId,
    messageId = null,
    filename,
    originalName,
    mimeType,
    fileSize,
    storagePath
  }) {
    const prisma = getPrisma();
    const attId = id || crypto.randomUUID();

    const created = await prisma.attachments.create({
      data: {
        id: attId,
        conversation_id: conversationId,
        message_id: messageId,
        filename,
        original_name: originalName,
        mime_type: mimeType,
        file_size: fileSize,
        storage_path: storagePath
      }
    });

    return AttachmentService.serializeAttachment(created, attId);
  }

  /**
   * Associate attachments with a message ID.
   */
  static async linkAttachmentsToMessage(attachmentIds = [], messageId) {
    if (!attachmentIds || attachmentIds.length === 0) return;
    const prisma = getPrisma();
    await prisma.attachments.updateMany({
      where: { id: { in: attachmentIds } },
      data: { message_id: messageId }
    });
  }

  /**
   * Get attachment by ID with ownership check.
   */
  static async getAttachmentById(id, userId = 'user_default') {
    const prisma = getPrisma();
    const row = await prisma.attachments.findFirst({
      where: {
        id,
        conversations: { user_id: userId }
      }
    });

    if (!row) {
      return null;
    }

    return AttachmentService.serializeAttachment(row, id);
  }

  /**
   * Delete attachment from DB and disk.
   */
  static async deleteAttachment(id, userId = 'user_default') {
    const prisma = getPrisma();
    const row = await prisma.attachments.findFirst({
      where: {
        id,
        conversations: { user_id: userId }
      },
      select: { storage_path: true }
    });

    if (!row) {
      throw new Error('Attachment not found or unauthorized');
    }

    const { storage_path } = row;

    await prisma.attachments.delete({ where: { id } });

    try {
      await fs.unlink(storage_path);
    } catch {}

    return { success: true, id };
  }
}

