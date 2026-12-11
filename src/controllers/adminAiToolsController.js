import { getPool } from '../db/pool.js';

export const AdminAiToolsController = {
  async listTools(req, res) {
    try {
      const pool = getPool();
      const [toolRows] = await pool.query(
        'SELECT id, name, category, format, description, status, sort_order, updated_at FROM admin_ai_tools ORDER BY sort_order ASC, id ASC'
      );

      const [usageRows] = await pool.query(
        'SELECT details, units FROM usage_records WHERE details IS NOT NULL'
      );

      const countsByToolId = new Map();
      const countsByFormat = new Map();

      for (const row of usageRows || []) {
        let parsed = null;
        try {
          parsed = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
        } catch {
          parsed = null;
        }
        if (!parsed || typeof parsed !== 'object') continue;
        const units = Number(row.units || 1);
        if (parsed.toolId) {
          countsByToolId.set(parsed.toolId, (countsByToolId.get(parsed.toolId) || 0) + units);
        } else if (parsed.format) {
          countsByFormat.set(parsed.format, (countsByFormat.get(parsed.format) || 0) + units);
        }
      }

      const tools = (toolRows || []).map((t) => ({
        id: t.id,
        name: t.name,
        category: t.category,
        format: t.format,
        description: t.description,
        status: t.status,
        enabled: t.status === 'ACTIVE',
        runsCount: (countsByToolId.get(t.id) || 0) + (countsByFormat.get(t.format) || 0),
        updatedAt: t.updated_at,
      }));

      return res.status(200).json({
        success: true,
        tools,
        usageTrackingNote: 'Counts reflect only usage_records with explicit toolId or format metadata.',
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load AI tools catalog.' });
    }
  },

  async updateTool(req, res) {
    try {
      const { toolId } = req.params;
      const body = req.body || {};

      let nextStatus = null;
      if (typeof body.enabled === 'boolean') {
        nextStatus = body.enabled ? 'ACTIVE' : 'DISABLED';
      } else if (body.status === 'ACTIVE' || body.status === 'DISABLED') {
        nextStatus = body.status;
      }

      if (!nextStatus) {
        return res.status(400).json({
          success: false,
          error: 'Valid enabled (boolean) or status (ACTIVE|DISABLED) is required.',
        });
      }

      const pool = getPool();
      const [result] = await pool.query(
        'UPDATE admin_ai_tools SET status = ? WHERE id = ?',
        [nextStatus, toolId]
      );

      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'AI tool not found.' });
      }

      const [rows] = await pool.query(
        'SELECT id, name, category, format, description, status, updated_at FROM admin_ai_tools WHERE id = ? LIMIT 1',
        [toolId]
      );
      const t = rows[0];
      return res.status(200).json({
        success: true,
        tool: {
          id: t.id,
          name: t.name,
          category: t.category,
          format: t.format,
          description: t.description,
          status: t.status,
          enabled: t.status === 'ACTIVE',
          updatedAt: t.updated_at,
        },
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update AI tool.' });
    }
  },

  async assertToolEnabled({ toolId = null, format = null } = {}) {
    if (!toolId && !format) return { enabled: true };
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, name, format, status FROM admin_ai_tools WHERE id = ? OR format = ? LIMIT 1',
      [toolId || '', format || '']
    );
    const row = rows?.[0];
    if (row && row.status !== 'ACTIVE') {
      const err = new Error(`AI tool "${row.name}" is currently disabled by administrator.`);
      err.statusCode = 403;
      err.code = 'AI_TOOL_DISABLED';
      throw err;
    }
    return { enabled: true, tool: row || null };
  }
};
