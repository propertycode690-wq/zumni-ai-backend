import { getPrisma } from '../db/prisma.js';
import crypto from 'crypto';

export class SupportController {
  /**
   * GET /api/support/tickets
   */
  static async listUserTickets(req, res) {
    try {
      const prisma = getPrisma();
      const userId = req.user?.id || 'usr_creator';
      const rows = await prisma.support_tickets.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' }
      });
      return res.status(200).json({ success: true, tickets: rows });
    } catch (err) {
      console.error('[SupportController] listUserTickets error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/support/tickets
   */
  static async createTicket(req, res) {
    try {
      const prisma = getPrisma();
      const userId = req.user?.id || 'usr_creator';
      const userEmail = req.user?.email || 'creator@zunme.ai';
      const userName = req.user?.name || 'Creator User';
      const { subject, category, message, priority } = req.body;

      if (!subject || !message) {
        return res.status(400).json({ success: false, error: 'Subject and message are required.' });
      }

      const id = 'tkt_' + crypto.randomBytes(4).toString('hex');
      await prisma.support_tickets.create({
        data: {
          id,
          user_id: userId,
          user_email: userEmail,
          user_name: userName,
          subject,
          category: category || 'Technical',
          status: 'OPEN',
          priority: priority || 'Medium',
          message
        }
      });

      return res.status(201).json({
        success: true,
        ticket: {
          id,
          subject,
          category: category || 'Technical',
          status: 'OPEN',
          priority: priority || 'Medium',
          createdAt: new Date().toISOString()
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/support/tickets/:id
   */
  static async getTicket(req, res) {
    try {
      const prisma = getPrisma();
      const { id } = req.params;
      const userId = req.user?.id;
      const userRole = (req.user?.role || 'USER').toUpperCase();
      const ticket = await prisma.support_tickets.findUnique({ where: { id } });
      if (!ticket) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }
      if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN' && ticket.user_id !== userId) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }

      const mRows = await prisma.support_messages.findMany({
        where: { ticket_id: id },
        orderBy: { created_at: 'asc' }
      });

      return res.status(200).json({
        success: true,
        ticket,
        messages: mRows
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/support/tickets/:id/messages
   */
  static async addMessage(req, res) {
    try {
      const prisma = getPrisma();
      const { id } = req.params;
      const { message } = req.body;
      const senderId = req.user?.id;
      const senderRole = (req.user?.role || 'USER').toUpperCase();

      if (!message || !message.trim()) {
        return res.status(400).json({ success: false, error: 'Message cannot be empty.' });
      }

      const ticket = await prisma.support_tickets.findUnique({
        where: { id },
        select: { user_id: true }
      });
      if (!ticket) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }
      if (senderRole !== 'ADMIN' && senderRole !== 'SUPER_ADMIN' && ticket.user_id !== senderId) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }

      const msgId = 'tmsg_' + crypto.randomBytes(6).toString('hex');
      await prisma.support_messages.create({
        data: {
          id: msgId,
          ticket_id: id,
          sender_id: senderId,
          sender_role: senderRole,
          message: message.trim()
        }
      });

      // If sender is admin, update status to IN_PROGRESS
      if (senderRole === 'ADMIN' || senderRole === 'SUPER_ADMIN') {
        await prisma.support_tickets.update({
          where: { id },
          data: { status: 'IN_PROGRESS' }
        });
      }

      return res.status(201).json({ success: true, messageId: msgId });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Admin Endpoints: /api/admin/support/tickets
   */
  static async adminListTickets(req, res) {
    try {
      const prisma = getPrisma();
      const { status, priority, category, search } = req.query;

      const ALLOWED_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
      const ALLOWED_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

      if (status && status !== 'ALL' && !ALLOWED_STATUSES.includes(String(status))) {
        return res.status(400).json({ success: false, error: 'Invalid status filter.' });
      }
      if (priority && priority !== 'ALL' && !ALLOWED_PRIORITIES.includes(String(priority))) {
        return res.status(400).json({ success: false, error: 'Invalid priority filter.' });
      }

      const where = {};
      if (status && status !== 'ALL') where.status = String(status);
      if (priority && priority !== 'ALL') where.priority = String(priority);
      if (category && category !== 'ALL') where.category = String(category);
      if (search && String(search).trim()) {
        const q = String(search).trim();
        where.OR = [
          { id: { contains: q } },
          { subject: { contains: q } },
          { message: { contains: q } },
          { user_email: { contains: q } },
          { user_name: { contains: q } }
        ];
      }

      const rows = await prisma.support_tickets.findMany({
        where,
        orderBy: { created_at: 'desc' }
      });
      return res.status(200).json({ success: true, tickets: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async adminUpdateTicket(req, res) {
    try {
      const prisma = getPrisma();
      const { id } = req.params;
      const { status, priority } = req.body || {};

      const ALLOWED_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
      const ALLOWED_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

      if (!id || typeof id !== 'string') {
        return res.status(400).json({ success: false, error: 'Invalid ticket ID.' });
      }
      if (status === undefined && priority === undefined) {
        return res.status(400).json({ success: false, error: 'At least status or priority is required.' });
      }
      if (status !== undefined && !ALLOWED_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, error: `Invalid status. Allowed: ${ALLOWED_STATUSES.join(', ')}` });
      }
      if (priority !== undefined && !ALLOWED_PRIORITIES.includes(priority)) {
        return res.status(400).json({ success: false, error: `Invalid priority. Allowed: ${ALLOWED_PRIORITIES.join(', ')}` });
      }

      const prev = await prisma.support_tickets.findUnique({
        where: { id },
        select: { id: true, status: true, priority: true }
      });
      if (!prev) {
        return res.status(404).json({ success: false, error: 'Support ticket not found.' });
      }

      const updateData = {};
      if (status !== undefined) updateData.status = status;
      if (priority !== undefined) updateData.priority = priority;

      await prisma.support_tickets.update({ where: { id }, data: updateData });

      const nextStatus = status ?? prev.status;
      const nextPriority = priority ?? prev.priority;

      if (status !== undefined && status !== prev.status) {
        const auditId = `aud_${crypto.randomBytes(8).toString('hex')}`;
        const actor = String(req.user?.email || req.user?.id || 'admin').slice(0, 128);
        const role = String(req.user?.role || 'ADMIN').slice(0, 64);
        const resource = `support_ticket:${id} (${prev.status} -> ${nextStatus})`.slice(0, 255);
        const ipAddress = String(req.ip || '127.0.0.1').slice(0, 64);
        await prisma.settings_audit_logs.create({
          data: {
            id: auditId,
            actor,
            role,
            action: 'SUPPORT_TICKET_STATUS_UPDATED',
            resource,
            ip_address: ipAddress,
            status: 'SUCCESS'
          }
        });
      }

      return res.status(200).json({ success: true, id, status: nextStatus, priority: nextPriority });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

