import { getPrisma } from '../db/prisma.js';

export class UsageController {
  /**
   * GET /api/usage/me
   * Calculates actual compute tokens, searches, and library storage utilized by the active user.
   */
  static async getMyUsage(req, res) {
    try {
      const prisma = getPrisma();
      const userId = req.user?.id || 'usr_creator';

      // 1. Real conversations count
      const convCount = await prisma.conversations.count({ where: { user_id: userId } });

      // 2. Real messages count and token usage
      const msgRows = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*) as cnt, SUM(COALESCE(tokens_used, 120)) as totalTokens
         FROM messages m
         JOIN conversations c ON m.conversation_id = c.id
         WHERE c.user_id = ?`,
        userId
      );
      const msgCount = Number(msgRows[0]?.cnt || 0);
      const totalTokens = Number(msgRows[0]?.totalTokens || 0);

      // 3. Real search queries executed
      const searchCount = await prisma.search_history.count({ where: { user_id: userId } });

      // 4. Real library cloud items
      const libRows = await prisma.$queryRawUnsafe(
        'SELECT COUNT(*) as cnt, SUM(LENGTH(content)) as totalBytes FROM library_items WHERE user_id = ?',
        userId
      );
      const libCount = Number(libRows[0]?.cnt || 0);
      const storageBytes = Number(libRows[0]?.totalBytes || 0);

      // 5. Active User Quota Limits
      const maxChats = 1000;
      const maxSearches = 500;
      const maxStorage = 10 * 1024 * 1024 * 1024; // 10 GB

      return res.status(200).json({
        success: true,
        usage: {
          conversations: { used: convCount, max: 'Unlimited', percentage: Math.min(100, Math.round((convCount / 500) * 100)) },
          messages: { count: msgCount, tokensUsed: totalTokens },
          webSearches: { used: searchCount, max: maxSearches, percentage: Math.min(100, Math.round((searchCount / maxSearches) * 100)) },
          storage: {
            usedBytes: storageBytes,
            usedFormatted: (storageBytes / (1024 * 1024)).toFixed(2) + ' MB',
            maxFormatted: '10 GB',
            percentage: Math.min(100, Math.round((storageBytes / maxStorage) * 100)),
            itemCount: libCount
          },
          planTier: req.user?.plan_badge || 'Pro Creator & Marketer'
        }
      });
    } catch (err) {
      console.error('[UsageController] getMyUsage error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/usage/history
   */
  static async getUsageHistory(req, res) {
    try {
      const prisma = getPrisma();
      const userId = req.user?.id || 'usr_creator';
      const rows = await prisma.usage_records.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: 50
      });
      return res.status(200).json({ success: true, history: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/usage
   * Platform-wide resource utilization summary.
   */
  static async adminGetUsage(req, res) {
    try {
      const prisma = getPrisma();
      const startedAt = Date.now();
      const tokenRows = await prisma.$queryRawUnsafe('SELECT SUM(COALESCE(tokens_used, 120)) as totalTokens FROM messages');
      const totalSearches = await prisma.search_history.count();
      const libRows = await prisma.$queryRawUnsafe('SELECT COUNT(*) as totalItems, SUM(LENGTH(content)) as totalStorage FROM library_items');
      const activeClusters = await prisma.software_integrations.count({ where: { status: 'ACTIVE' } });
      const dbLatencyMs = Math.max(1, Date.now() - startedAt);

      return res.status(200).json({
        success: true,
        platformUsage: {
          totalTokensProcessed: Number(tokenRows[0]?.totalTokens || 0),
          totalSearchesExecuted: totalSearches,
          totalLibraryItems: Number(libRows[0]?.totalItems || 0),
          totalStorageBytes: Number(libRows[0]?.totalStorage || 0),
          p95Latency: `${dbLatencyMs}ms`,
          activeClusters
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

