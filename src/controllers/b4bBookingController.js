import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';

const ALLOWED_FORMATS = new Set(['VIDEO', 'PHONE', 'GROUP']);

export const B4bBookingController = {
  async createBooking(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const body = req.body || {};
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const preferredDate = typeof body.preferredDate === 'string' ? body.preferredDate.trim() : '';
      const preferredTime = typeof body.preferredTime === 'string' ? body.preferredTime.trim() : '';
      const format = typeof body.format === 'string' && ALLOWED_FORMATS.has(body.format.toUpperCase())
        ? body.format.toUpperCase()
        : 'VIDEO';
      const teamSize = typeof body.teamSize === 'string' && body.teamSize.trim()
        ? body.teamSize.trim()
        : '1-5 members';
      const contactName = typeof body.contactName === 'string' ? body.contactName.trim() : '';
      const contactEmail = typeof body.contactEmail === 'string' ? body.contactEmail.trim() : '';
      const contactPhone = typeof body.contactPhone === 'string' ? body.contactPhone.trim() : null;
      const notes = typeof body.notes === 'string' ? body.notes.trim() : null;
      const brandName = typeof body.brandName === 'string' && body.brandName.trim()
        ? body.brandName.trim()
        : 'B4B America';

      if (!topic || !preferredDate || !preferredTime || !contactName || !contactEmail) {
        return res.status(400).json({
          success: false,
          error: 'topic, preferredDate, preferredTime, contactName, and contactEmail are required.'
        });
      }

      const organizationId = req.user?.organizationId || req.user?.organization_id || null;
      const rawKey = req.headers?.['idempotency-key'] || body.idempotencyKey || null;
      const idempotencyKey = rawKey ? String(rawKey).slice(0, 128) : null;

      const prisma = getPrisma();

      if (idempotencyKey) {
        const existing = await prisma.b4b_bookings.findFirst({
          where: { user_id: userId, idempotency_key: idempotencyKey }
        });
        if (existing) {
          return res.status(200).json({
            success: true,
            duplicate: true,
            booking: existing
          });
        }
      }

      const bookingId = `b4b_${crypto.randomUUID().slice(0, 12)}`;
      const created = await prisma.b4b_bookings.create({
        data: {
          id: bookingId,
          user_id: userId,
          organization_id: organizationId,
          brand_name: brandName,
          topic,
          preferred_date: preferredDate,
          preferred_time: preferredTime,
          format,
          team_size: teamSize,
          contact_name: contactName,
          contact_email: contactEmail,
          contact_phone: contactPhone,
          notes,
          status: 'CONFIRMED',
          idempotency_key: idempotencyKey
        }
      });

      return res.status(201).json({
        success: true,
        booking: created || {
          id: bookingId,
          user_id: userId,
          organization_id: organizationId,
          brand_name: brandName,
          topic,
          preferred_date: preferredDate,
          preferred_time: preferredTime,
          format,
          team_size: teamSize,
          contact_name: contactName,
          contact_email: contactEmail,
          contact_phone: contactPhone,
          notes,
          status: 'CONFIRMED'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to create B4B booking.' });
    }
  },

  async listBookings(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const prisma = getPrisma();
      const limit = Math.min(Math.max(parseInt(req.query?.limit, 10) || 50, 1), 100);
      const offset = Math.max(parseInt(req.query?.offset, 10) || 0, 0);

      const rows = await prisma.b4b_bookings.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: limit,
        skip: offset
      });

      return res.status(200).json({ success: true, bookings: rows || [] });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load B4B bookings.' });
    }
  },

  async getBookingById(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const booking = await prisma.b4b_bookings.findUnique({ where: { id } });

      if (!booking) {
        return res.status(404).json({ success: false, error: 'Booking not found.' });
      }

      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
      const userOrg = req.user?.organizationId || req.user?.organization_id || null;
      const sameOrg = Boolean(userOrg && booking.organization_id && userOrg === booking.organization_id);

      if (booking.user_id !== userId && !sameOrg && !isAdmin) {
        return res.status(404).json({ success: false, error: 'Booking not found.' });
      }

      return res.status(200).json({ success: true, booking });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load B4B booking.' });
    }
  }
};
