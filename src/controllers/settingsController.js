import { getPrisma } from '../db/prisma.js';
import crypto from 'crypto';
import { PlatformSettingsService } from '../services/platformSettingsService.js';

export class SettingsController {
  /**
   * GET /api/admin/settings
   * Returns all platform configuration key-values.
   */
  static async getSettings(req, res) {
    try {
      const prisma = getPrisma();
      const rows = await prisma.platform_settings.findMany({
        select: {
          id: true,
          setting_key: true,
          setting_value: true,
          category: true,
          updated_by: true,
          updated_at: true
        }
      });

      const settingsMap = {};
      for (const r of rows) {
        let val = r.setting_value;
        try {
          val = JSON.parse(r.setting_value);
        } catch {}
        settingsMap[r.setting_key] = val;
      }

      PlatformSettingsService.invalidateCache();

      return res.status(200).json({
        success: true,
        settings: settingsMap,
        raw: rows
      });
    } catch (err) {
      console.error('[SettingsController] getSettings error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/admin/settings
   * Updates multiple global platform settings and creates an audit trail.
   */
  static async updateSettings(req, res) {
    try {
      const prisma = getPrisma();
      const updates = req.body || {};
      const actorName = req.user?.name || 'SuperAdmin';
      const actorRole = req.user?.role || 'SUPER_ADMIN';

      for (const [key, val] of Object.entries(updates)) {
        const strVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
        const id = 'set_' + crypto.randomBytes(6).toString('hex');

        await prisma.platform_settings.upsert({
          where: { setting_key: key },
          update: { setting_value: strVal, updated_by: actorName },
          create: { id, setting_key: key, setting_value: strVal, updated_by: actorName }
        });
      }

      // Log audit
      const auditId = 'audit_' + crypto.randomBytes(6).toString('hex');
      await prisma.settings_audit_logs.create({
        data: {
          id: auditId,
          actor: actorName,
          role: actorRole,
          action: 'SETTINGS_BATCH_UPDATE',
          resource: `Updated keys: ${Object.keys(updates).join(', ')}`,
          ip_address: req.ip || '127.0.0.1',
          status: 'SUCCESS'
        }
      });

      PlatformSettingsService.invalidateCache();

      return res.status(200).json({
        success: true,
        message: 'Platform configuration updated successfully.',
        updatedKeys: Object.keys(updates)
      });
    } catch (err) {
      console.error('[SettingsController] updateSettings error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/settings/:key
   */
  static async getSettingByKey(req, res) {
    try {
      const prisma = getPrisma();
      const { key } = req.params;
      const row = await prisma.platform_settings.findUnique({
        where: { setting_key: key },
        select: { setting_value: true }
      });
      if (!row) {
        return res.status(404).json({ success: false, error: `Setting '${key}' not found.` });
      }
      let val = row.setting_value;
      try { val = JSON.parse(val); } catch {}
      PlatformSettingsService.invalidateCache();

      return res.status(200).json({ success: true, key, value: val });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

