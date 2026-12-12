import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';

export class FeedbackService {
  static async submitFeedback({ messageId, rating, comment = null }) {
    if (!messageId) {
      throw new Error('Message ID is required');
    }
    if (!['like', 'dislike'].includes(rating)) {
      throw new Error("Rating must be 'like' or 'dislike'");
    }

    const prisma = getPrisma();

    // Check message exists
    const msg = await prisma.messages.findUnique({
      where: { id: messageId },
      select: { id: true }
    });
    if (!msg) {
      throw new Error('Message not found');
    }

    // Check if feedback already exists for this message, if so update it
    const existing = await prisma.feedback.findFirst({
      where: { message_id: messageId },
      select: { id: true }
    });
    if (existing) {
      await prisma.feedback.update({
        where: { id: existing.id },
        data: { rating, comment, created_at: new Date() }
      });
      return { id: existing.id, messageId, rating, comment };
    }

    const id = crypto.randomUUID();
    await prisma.feedback.create({
      data: { id, message_id: messageId, rating, comment }
    });

    return { id, messageId, rating, comment };
  }
}

