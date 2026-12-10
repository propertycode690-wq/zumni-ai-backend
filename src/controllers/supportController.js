import { getPool } from '../db/pool.js';
import crypto from 'crypto';

export class SupportController {
  /**
   * GET /api/support/tickets
   */
  static async listUserTickets(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const [rows] = await pool.query(
        'SELECT * FROM support_tickets WHERE user_id = ? ORDER BY created_at DESC',
        [userId]
      );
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
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const userEmail = req.user?.email || 'creator@zunme.ai';
      const userName = req.user?.name || 'Creator User';
      const { subject, category, message, priority } = req.body;

      if (!subject || !message) {
        return res.status(400).json({ success: false, error: 'Subject and message are required.' });
      }

      const id = 'tkt_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO support_tickets (id, user_id, user_email, user_name, subject, category, status, priority, message)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        [id, userId, userEmail, userName, subject, category || 'Technical', priority || 'Medium', message]
      );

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
      const pool = getPool();
      const { id } = req.params;
      const userId = req.user?.id;
      const userRole = (req.user?.role || 'USER').toUpperCase();
      const [tRows] = await pool.query('SELECT * FROM support_tickets WHERE id = ?', [id]);
      if (tRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }
      if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN' && tRows[0].user_id !== userId) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }

      const [mRows] = await pool.query('SELECT * FROM support_messages WHERE ticket_id = ? ORDER BY created_at ASC', [id]);

      return res.status(200).json({
        success: true,
        ticket: tRows[0],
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
      const pool = getPool();
      const { id } = req.params;
      const { message } = req.body;
      const senderId = req.user?.id;
      const senderRole = (req.user?.role || 'USER').toUpperCase();

      if (!message || !message.trim()) {
        return res.status(400).json({ success: false, error: 'Message cannot be empty.' });
      }

      const [tRows] = await pool.query('SELECT user_id FROM support_tickets WHERE id = ?', [id]);
      if (tRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }
      if (senderRole !== 'ADMIN' && senderRole !== 'SUPER_ADMIN' && tRows[0].user_id !== senderId) {
        return res.status(404).json({ success: false, error: 'Ticket not found.' });
      }

      const msgId = 'tmsg_' + crypto.randomBytes(6).toString('hex');
      await pool.query(
        `INSERT INTO support_messages (id, ticket_id, sender_id, sender_role, message)
         VALUES (?, ?, ?, ?, ?)`,
        [msgId, id, senderId, senderRole, message.trim()]
      );

      // If sender is admin, update status to IN_PROGRESS
      if (senderRole === 'ADMIN' || senderRole === 'SUPER_ADMIN') {
        await pool.query("UPDATE support_tickets SET status = 'IN_PROGRESS' WHERE id = ?", [id]);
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
      const pool = getPool();
      const { status, priority, category, search } = req.query;

      const ALLOWED_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
      const ALLOWED_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

      if (status && status !== 'ALL' && !ALLOWED_STATUSES.includes(String(status))) {
        return res.status(400).json({ success: false, error: 'Invalid status filter.' });
      }
      if (priority && priority !== 'ALL' && !ALLOWED_PRIORITIES.includes(String(priority))) {
        return res.status(400).json({ success: false, error: 'Invalid priority filter.' });
      }

      let query = 'SELECT * FROM support_tickets WHERE 1=1';
      const params = [];

      if (status && status !== 'ALL') {
        query += ' AND status = ?';
        params.push(status);
      }

      if (priority && priority !== 'ALL') {
        query += ' AND priority = ?';
        params.push(priority);
      }

      if (category && category !== 'ALL') {
        query += ' AND category = ?';
        params.push(category);
      }

      if (search && String(search).trim()) {
        query += ' AND (id LIKE ? OR subject LIKE ? OR message LIKE ? OR user_email LIKE ? OR user_name LIKE ?)';
        const wild = `%${String(search).trim()}%`;
        params.push(wild, wild, wild, wild, wild);
      }

      query += ' ORDER BY created_at DESC';

      const [rows] = await pool.query(query, params);
      return res.status(200).json({ success: true, tickets: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async adminUpdateTicket(req, res) {
    try {
      const pool = getPool();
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

      const [existingRows] = await pool.query(
        'SELECT id, status, priority FROM support_tickets WHERE id = ? LIMIT 1',
        [id]
      );
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Support ticket not found.' });
      }
      const prev = existingRows[0];

      await pool.query(
        `UPDATE support_tickets
         SET status = COALESCE(?, status),
             priority = COALESCE(?, priority)
         WHERE id = ?`,
        [status ?? null, priority ?? null, id]
      );

      const nextStatus = status ?? prev.status;
      const nextPriority = priority ?? prev.priority;

      if (status !== undefined && status !== prev.status) {
        const auditId = `aud_${crypto.randomBytes(8).toString('hex')}`;
        const actor = String(req.user?.email || req.user?.id || 'admin').slice(0, 128);
        const role = String(req.user?.role || 'ADMIN').slice(0, 64);
        const resource = `support_ticket:${id} (${prev.status} -> ${nextStatus})`.slice(0, 255);
        const ipAddress = String(req.ip || '127.0.0.1').slice(0, 64);
        await pool.query(
          `INSERT INTO settings_audit_logs (id, actor, role, action, resource, ip_address, status)
           VALUES (?, ?, ?, 'SUPPORT_TICKET_STATUS_UPDATED', ?, ?, 'SUCCESS')`,
          [auditId, actor, role, resource, ipAddress]
        );
      }

      return res.status(200).json({ success: true, id, status: nextStatus, priority: nextPriority });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

