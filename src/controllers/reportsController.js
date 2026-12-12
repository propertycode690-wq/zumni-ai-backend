import { getPrisma } from '../db/prisma.js';

export class ReportsController {
  /**
   * GET /api/admin/reports/overview?range=7d|30d|90d|all
   * Returns empirical data-driven analytics and telemetry breakdowns.
   */
  static async getOverview(req, res) {
    try {
      const prisma = getPrisma();
      const range = String(req.query?.range || '30d').toLowerCase();
      const daysMap = { '7d': 7, '30d': 30, '90d': 90 };
      const days = daysMap[range] || null;
      const dateClause = days ? ' WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)' : '';
      const dateParams = days ? [days] : [];

      // Feature allocation & volume counts from real DB rows
      const msgRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt, COALESCE(SUM(COALESCE(tokens_used, 0)), 0) as totalTokens FROM messages${dateClause}`,
        ...dateParams
      );
      const searchRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt FROM search_history${dateClause}`,
        ...dateParams
      );
      const libRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt, COALESCE(SUM(LENGTH(COALESCE(content, ''))), 0) as totalBytes FROM library_items${dateClause}`,
        ...dateParams
      );
      const whRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt FROM warehouse_templates${dateClause}`,
        ...dateParams
      );
      const subRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt FROM creator_submissions${dateClause ? ' WHERE submitted_at >= DATE_SUB(NOW(), INTERVAL ? DAY)' : ''}`,
        ...dateParams
      );

      let attachmentBytes = 0;
      try {
        const attRows = await prisma.$queryRawUnsafe(
          `SELECT COALESCE(SUM(COALESCE(file_size, 0)), 0) as totalBytes FROM attachments${dateClause}`,
          ...dateParams
        );
        attachmentBytes = Number(attRows[0]?.totalBytes || 0);
      } catch {}

      let dbLatencyMs = 0;
      try {
        const t0 = performance.now();
        await prisma.$queryRawUnsafe('SELECT 1');
        dbLatencyMs = Math.max(1, Math.round(performance.now() - t0));
      } catch {}

      const msgCount = Number(msgRows[0]?.cnt || 0);
      const totalTokens = Number(msgRows[0]?.totalTokens || 0);
      const searchCount = Number(searchRows[0]?.cnt || 0);
      const libCount = Number(libRows[0]?.cnt || 0);
      const libBytes = Number(libRows[0]?.totalBytes || 0);
      const whCount = Number(whRows[0]?.cnt || 0);
      const subCount = Number(subRows[0]?.cnt || 0);
      const totalStorageBytes = libBytes + attachmentBytes;

      const totalOps = msgCount + searchCount + libCount + whCount;
      const pct = (n) => (totalOps > 0 ? Math.round((n / totalOps) * 100) : 0);

      const telemetryFeatures = [
        {
          label: 'AI Conversational Assistant',
          percent: pct(msgCount),
          count: `${msgCount} active records`,
          color: '#7C3AED',
          category: 'Chat'
        },
        {
          label: 'Live Web Search with Verified Citations',
          percent: pct(searchCount),
          count: `${searchCount} indexed queries`,
          color: '#38BDF8',
          category: 'Search'
        },
        {
          label: 'AI Warehouse Blueprints & Templates',
          percent: pct(whCount),
          count: `${whCount} catalog assets`,
          color: '#10B981',
          category: 'Warehouse'
        },
        {
          label: 'Personal Library & Saved Vault',
          percent: pct(libCount),
          count: `${libCount} curated items`,
          color: '#F59E0B',
          category: 'Library'
        }
      ];

      return res.status(200).json({
        success: true,
        range: days ? range : 'all',
        features: telemetryFeatures,
        telemetry: {
          totalMessages: msgCount,
          totalTokens,
          totalSearches: searchCount,
          totalLibraryItems: libCount,
          totalWarehouseTemplates: whCount,
          totalCreatorSubmissions: subCount,
          totalStorageBytes,
          dbLatencyMs,
          uptimeSeconds: Math.floor(process.uptime())
        }
      });
    } catch (err) {
      console.error('[ReportsController] getOverview error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/reports/export
   * Generates and streams real CSV export of database telemetry.
   */
  static async exportCsv(req, res) {
    try {
      const prisma = getPrisma();
      const rows = await prisma.$queryRawUnsafe(`
        SELECT 
          u.name as user_name,
          u.email,
          u.plan_badge,
          COUNT(DISTINCT c.id) as conversations_count,
          COUNT(DISTINCT m.id) as messages_count,
          u.created_at as joined_date
        FROM users u
        LEFT JOIN conversations c ON u.id = c.user_id
        LEFT JOIN messages m ON c.id = m.conversation_id
        GROUP BY u.id
      `);

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="zunme_analytics_report.csv"');

      let csv = 'User Name,Email,Plan Tier,Conversations,Messages,Joined Date\n';
      for (const r of rows) {
        csv += `"${r.user_name}","${r.email}","${r.plan_badge}",${r.conversations_count},${r.messages_count},"${r.joined_date}"\n`;
      }

      return res.status(200).send(csv);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

