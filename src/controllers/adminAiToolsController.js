import { getPrisma } from '../db/prisma.js';

export const AdminAiToolsController = {
  async listTools(req, res) {
    try {
      const prisma = getPrisma();
      const toolRows = await prisma.admin_ai_tools.findMany({
        select: {
          id: true,
          name: true,
          category: true,
          format: true,
          description: true,
          status: true,
          sort_order: true,
          updated_at: true
        },
        orderBy: [{ sort_order: 'asc' }, { id: 'asc' }]
      });

      const usageRows = await prisma.usage_records.findMany({
        where: { details: { not: null } },
        select: { details: true, units: true }
      });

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

      const prisma = getPrisma();
      const t = await prisma.admin_ai_tools
        .update({
          where: { id: toolId },
          data: { status: nextStatus },
          select: {
            id: true,
            name: true,
            category: true,
            format: true,
            description: true,
            status: true,
            updated_at: true
          }
        })
        .catch((err) => {
          if (err?.code === 'P2025') return null;
          throw err;
        });

      if (!t) {
        return res.status(404).json({ success: false, error: 'AI tool not found.' });
      }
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
    const prisma = getPrisma();
    const row = await prisma.admin_ai_tools.findFirst({
      where: {
        OR: [{ id: toolId || '' }, { format: format || '' }]
      },
      select: { id: true, name: true, format: true, status: true }
    });
    if (row && row.status !== 'ACTIVE') {
      const err = new Error(`AI tool "${row.name}" is currently disabled by administrator.`);
      err.statusCode = 403;
      err.code = 'AI_TOOL_DISABLED';
      throw err;
    }
    return { enabled: true, tool: row || null };
  }
};
