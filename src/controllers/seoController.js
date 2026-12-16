import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';

export class SeoController {
  static _getPool() {
    return getPool();
  }

  static async _writeAuditLog(pool, req, eventType, details) {
    try {
      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await pool.query(
        `INSERT INTO software_integration_audit_logs
         (id, software_id, tenant_id, user_id, event_type, details, ip_address)
         VALUES (?, 'seo-marketing', 'default', ?, ?, ?, ?)`,
        [
          logId,
          req?.user?.email || req?.user?.id || 'admin@zunme.ai',
          eventType,
          JSON.stringify(details || {}),
          req?.ip || '127.0.0.1'
        ]
      );
    } catch {
      // Audit logging is best-effort and must not fail SEO writes
    }
  }

  /**
   * GET /api/seo/keywords
   */
  static async listKeywords(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query(
        `SELECT k.* FROM seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         WHERE p.user_id = ?
         ORDER BY k.created_at DESC`,
        [userId]
      );

      const keywords = rows.map((r) => ({
        id: r.id,
        keyword: r.keyword,
        searchVolume: r.search_volume,
        difficulty: r.difficulty,
        difficultyScore: r.difficulty_score,
        cpc: r.cpc,
        intent: r.intent,
        status: r.status,
        projectId: r.project_id,
        createdAt: r.created_at
      }));

      return res.status(200).json({ success: true, keywords });
    } catch (err) {
      console.error('[SeoController] listKeywords error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/seo/keywords
   */
  static async createKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { keyword, searchVolume, difficulty, difficultyScore, cpc, intent, status, projectId } = req.body;

      if (!keyword || !String(keyword).trim()) {
        return res.status(400).json({ success: false, error: 'Keyword is required.' });
      }

      let resolvedProjectId = projectId || null;
      if (resolvedProjectId) {
        const [proj] = await pool.query(
          'SELECT id FROM seo_projects WHERE id = ? AND user_id = ? LIMIT 1',
          [resolvedProjectId, userId]
        );
        if (proj.length === 0) {
          return res.status(404).json({ success: false, error: 'SEO project not found or unauthorized.' });
        }
      } else {
        const [existingProj] = await pool.query(
          'SELECT id FROM seo_projects WHERE user_id = ? ORDER BY created_at ASC LIMIT 1',
          [userId]
        );
        if (existingProj.length > 0) {
          resolvedProjectId = existingProj[0].id;
        } else {
          resolvedProjectId = 'seop_' + crypto.randomBytes(4).toString('hex');
          await pool.query(
            'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
            [resolvedProjectId, userId, 'Default SEO Workspace', 'workspace.local', 'US']
          );
        }
      }

      const id = 'kw_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO seo_keywords (id, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          resolvedProjectId,
          String(keyword).trim(),
          searchVolume || 'N/A',
          difficulty || 'Unverified',
          difficultyScore ?? 0,
          cpc || 'N/A',
          intent || 'Informational',
          status || 'Targeted'
        ]
      );

      return res.status(201).json({
        success: true,
        keyword: {
          id,
          projectId: resolvedProjectId,
          keyword: String(keyword).trim(),
          searchVolume: searchVolume || 'N/A',
          difficulty: difficulty || 'Unverified',
          difficultyScore: difficultyScore ?? 0,
          cpc: cpc || 'N/A',
          intent: intent || 'Informational',
          status: status || 'Targeted'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/seo/keywords/:id
   */
  static async updateKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      const { id } = req.params;
      const { status, searchVolume, difficulty } = req.body;

      const [result] = await pool.query(
        `UPDATE seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         SET k.status = COALESCE(?, k.status),
             k.search_volume = COALESCE(?, k.search_volume),
             k.difficulty = COALESCE(?, k.difficulty)
         WHERE k.id = ? AND p.user_id = ?`,
        [status || null, searchVolume || null, difficulty || null, id, userId]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Keyword not found or unauthorized.' });
      }

      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/seo/keywords/:id
   */
  static async deleteKeyword(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      const { id } = req.params;
      const [result] = await pool.query(
        `DELETE k FROM seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         WHERE k.id = ? AND p.user_id = ?`,
        [id, userId]
      );
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Keyword not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Projects: GET /api/seo/projects & POST /api/seo/projects
   */
  static async listProjects(req, res) {
    try {
      const pool = SeoController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query('SELECT * FROM seo_projects WHERE user_id = ? ORDER BY created_at DESC', [userId]);
      return res.status(200).json({ success: true, projects: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async createProject(req, res) {
    try {
      const pool = SeoController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { name, domain, targetCountry } = req.body || {};
      const cleanName = String(name || '').trim() || 'SEO Project';
      const cleanDomain = String(domain || '').trim() || 'example.com';
      const cleanCountry = String(targetCountry || 'US').trim().slice(0, 10) || 'US';
      const id = 'seop_' + crypto.randomBytes(4).toString('hex');

      await pool.query(
        'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
        [id, userId, cleanName, cleanDomain, cleanCountry]
      );

      return res.status(201).json({
        success: true,
        project: { id, name: cleanName, domain: cleanDomain, targetCountry: cleanCountry }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/seo/overview
   * Platform-wide Admin SEO statistics across seo_projects and seo_keywords.
   */
  static async adminOverview(req, res) {
    try {
      const pool = SeoController._getPool();

      const [[projRow]] = await pool.query('SELECT COUNT(*) AS totalProjects FROM seo_projects');
      const [[kwAggRow]] = await pool.query(
        `SELECT
           COUNT(*) AS totalKeywords,
           COALESCE(ROUND(AVG(difficulty_score), 1), 0) AS avgDifficulty,
           COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'published' THEN 1 ELSE 0 END), 0) AS publishedKeywords
         FROM seo_keywords`
      );
      const [kwRows] = await pool.query(
        `SELECT id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status, project_id, created_at
         FROM seo_keywords
         ORDER BY created_at DESC
         LIMIT 100`
      );

      const keywords = (kwRows || []).map((r) => ({
        id: r.id,
        keyword: r.keyword,
        searchVolume: r.search_volume,
        difficulty: r.difficulty,
        difficultyScore: r.difficulty_score,
        cpc: r.cpc,
        intent: r.intent,
        status: r.status,
        projectId: r.project_id,
        createdAt: r.created_at
      }));

      return res.status(200).json({
        success: true,
        metrics: {
          totalProjects: Number(projRow?.totalProjects || 0),
          totalKeywords: Number(kwAggRow?.totalKeywords || 0),
          avgDifficulty: Number(kwAggRow?.avgDifficulty || 0),
          publishedKeywords: Number(kwAggRow?.publishedKeywords || 0)
        },
        keywords
      });
    } catch (err) {
      console.error('[SeoController] adminOverview error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/seo/projects
   * Platform-wide list of SEO projects with keyword counts for Admin management.
   */
  static async adminListProjects(req, res) {
    try {
      const pool = SeoController._getPool();
      const [rows] = await pool.query(
        `SELECT p.id, p.user_id, p.name, p.domain, p.target_country, p.created_at,
                COUNT(k.id) AS keyword_count
         FROM seo_projects p
         LEFT JOIN seo_keywords k ON k.project_id = p.id
         GROUP BY p.id, p.user_id, p.name, p.domain, p.target_country, p.created_at
         ORDER BY p.created_at DESC
         LIMIT 200`
      );

      const projects = (rows || []).map((r) => ({
        id: r.id,
        userId: r.user_id,
        name: r.name,
        domain: r.domain,
        targetCountry: r.target_country || 'US',
        keywordCount: Number(r.keyword_count || 0),
        createdAt: r.created_at
      }));

      return res.status(200).json({ success: true, projects });
    } catch (err) {
      console.error('[SeoController] adminListProjects error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve SEO projects.' });
    }
  }

  /**
   * POST /api/admin/seo/projects
   */
  static async adminCreateProject(req, res) {
    try {
      const pool = SeoController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { name, domain, targetCountry } = req.body || {};
      const cleanName = String(name || '').trim();
      const cleanDomain = String(domain || '').trim();
      const cleanCountry = String(targetCountry || 'US').trim().toUpperCase().slice(0, 10) || 'US';

      if (!cleanName || !cleanDomain) {
        return res.status(400).json({ success: false, error: 'Project name and domain are required.' });
      }

      const id = 'seop_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
        [id, userId, cleanName, cleanDomain, cleanCountry]
      );

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_PROJECT_CREATED', {
        projectId: id,
        name: cleanName,
        domain: cleanDomain
      });

      return res.status(201).json({
        success: true,
        project: {
          id,
          userId,
          name: cleanName,
          domain: cleanDomain,
          targetCountry: cleanCountry,
          keywordCount: 0,
          createdAt: new Date().toISOString()
        }
      });
    } catch (err) {
      console.error('[SeoController] adminCreateProject error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to create SEO project.' });
    }
  }

  /**
   * PATCH /api/admin/seo/projects/:id
   */
  static async adminUpdateProject(req, res) {
    try {
      const pool = SeoController._getPool();
      const { id } = req.params;
      const { name, domain, targetCountry } = req.body || {};

      const [existing] = await pool.query(
        'SELECT id, user_id, name, domain, target_country, created_at FROM seo_projects WHERE id = ? LIMIT 1',
        [id]
      );
      if (!existing || existing.length === 0) {
        return res.status(404).json({ success: false, error: 'SEO project not found.' });
      }

      const nextName = name !== undefined ? String(name).trim() : existing[0].name;
      const nextDomain = domain !== undefined ? String(domain).trim() : existing[0].domain;
      const nextCountry =
        targetCountry !== undefined
          ? String(targetCountry).trim().toUpperCase().slice(0, 10)
          : existing[0].target_country || 'US';

      if (!nextName || !nextDomain) {
        return res.status(400).json({ success: false, error: 'Project name and domain cannot be empty.' });
      }

      await pool.query(
        'UPDATE seo_projects SET name = ?, domain = ?, target_country = ? WHERE id = ?',
        [nextName, nextDomain, nextCountry || 'US', id]
      );

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_PROJECT_UPDATED', {
        projectId: id,
        name: nextName,
        domain: nextDomain
      });

      return res.status(200).json({
        success: true,
        project: {
          id,
          userId: existing[0].user_id,
          name: nextName,
          domain: nextDomain,
          targetCountry: nextCountry || 'US',
          createdAt: existing[0].created_at
        }
      });
    } catch (err) {
      console.error('[SeoController] adminUpdateProject error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to update SEO project.' });
    }
  }

  /**
   * DELETE /api/admin/seo/projects/:id
   */
  static async adminDeleteProject(req, res) {
    try {
      const pool = SeoController._getPool();
      const { id } = req.params;

      const [existing] = await pool.query('SELECT id, name FROM seo_projects WHERE id = ? LIMIT 1', [id]);
      if (!existing || existing.length === 0) {
        return res.status(404).json({ success: false, error: 'SEO project not found.' });
      }

      await pool.query('DELETE FROM seo_keywords WHERE project_id = ?', [id]);
      await pool.query('DELETE FROM seo_projects WHERE id = ?', [id]);

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_PROJECT_DELETED', {
        projectId: id,
        name: existing[0].name
      });

      return res.status(200).json({ success: true, id });
    } catch (err) {
      console.error('[SeoController] adminDeleteProject error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to delete SEO project.' });
    }
  }

  /**
   * POST /api/admin/seo/keywords
   */
  static async adminCreateKeyword(req, res) {
    try {
      const pool = SeoController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { keyword, searchVolume, difficulty, difficultyScore, cpc, intent, status, projectId } = req.body || {};
      const cleanKeyword = String(keyword || '').trim();
      if (!cleanKeyword) {
        return res.status(400).json({ success: false, error: 'Keyword is required.' });
      }

      let resolvedProjectId = projectId ? String(projectId).trim() : null;
      if (resolvedProjectId) {
        const [proj] = await pool.query('SELECT id FROM seo_projects WHERE id = ? LIMIT 1', [resolvedProjectId]);
        if (!proj || proj.length === 0) {
          return res.status(404).json({ success: false, error: 'Selected SEO project not found.' });
        }
      } else {
        const [existingProj] = await pool.query('SELECT id FROM seo_projects ORDER BY created_at ASC LIMIT 1');
        if (existingProj && existingProj.length > 0) {
          resolvedProjectId = existingProj[0].id;
        } else {
          resolvedProjectId = 'seop_' + crypto.randomBytes(4).toString('hex');
          await pool.query(
            'INSERT INTO seo_projects (id, user_id, name, domain, target_country) VALUES (?, ?, ?, ?, ?)',
            [resolvedProjectId, userId, 'Platform SEO Workspace', 'zunme.ai', 'US']
          );
        }
      }

      const rawScore = Number(difficultyScore);
      const clampedScore = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 50;
      const cleanDifficulty = String(difficulty || '').trim() || (clampedScore <= 35 ? 'Easy' : clampedScore <= 65 ? 'Moderate' : 'Hard');
      const cleanVolume = String(searchVolume || '').trim() || 'N/A';
      const cleanCpc = String(cpc || '').trim() || 'N/A';
      const cleanIntent = String(intent || '').trim() || 'Informational';
      const cleanStatus = String(status || '').trim() || 'Targeted';

      const id = 'kw_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO seo_keywords (id, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, resolvedProjectId, cleanKeyword, cleanVolume, cleanDifficulty, clampedScore, cleanCpc, cleanIntent, cleanStatus]
      );

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_KEYWORD_CREATED', {
        keywordId: id,
        projectId: resolvedProjectId,
        keyword: cleanKeyword
      });

      return res.status(201).json({
        success: true,
        keyword: {
          id,
          projectId: resolvedProjectId,
          keyword: cleanKeyword,
          searchVolume: cleanVolume,
          difficulty: cleanDifficulty,
          difficultyScore: clampedScore,
          cpc: cleanCpc,
          intent: cleanIntent,
          status: cleanStatus,
          createdAt: new Date().toISOString()
        }
      });
    } catch (err) {
      console.error('[SeoController] adminCreateKeyword error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to create SEO keyword.' });
    }
  }

  /**
   * PATCH /api/admin/seo/keywords/:id
   */
  static async adminUpdateKeyword(req, res) {
    try {
      const pool = SeoController._getPool();
      const { id } = req.params;
      const { keyword, searchVolume, difficulty, difficultyScore, cpc, intent, status, projectId } = req.body || {};

      const [existing] = await pool.query(
        'SELECT id, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status, created_at FROM seo_keywords WHERE id = ? LIMIT 1',
        [id]
      );
      if (!existing || existing.length === 0) {
        return res.status(404).json({ success: false, error: 'SEO keyword not found.' });
      }

      const cur = existing[0];
      const nextKeyword = keyword !== undefined ? String(keyword).trim() : cur.keyword;
      if (!nextKeyword) {
        return res.status(400).json({ success: false, error: 'Keyword cannot be empty.' });
      }

      let nextProjectId = cur.project_id;
      if (projectId !== undefined && projectId !== null && String(projectId).trim() !== '') {
        const candidateProjId = String(projectId).trim();
        const [proj] = await pool.query('SELECT id FROM seo_projects WHERE id = ? LIMIT 1', [candidateProjId]);
        if (!proj || proj.length === 0) {
          return res.status(404).json({ success: false, error: 'Selected SEO project not found.' });
        }
        nextProjectId = candidateProjId;
      }

      const parsedScore = difficultyScore !== undefined ? Number(difficultyScore) : Number(cur.difficulty_score ?? 50);
      const nextScore = Number.isFinite(parsedScore) ? Math.max(0, Math.min(100, Math.round(parsedScore))) : 50;
      const nextVolume = searchVolume !== undefined ? String(searchVolume).trim() || 'N/A' : cur.search_volume;
      const nextDifficulty = difficulty !== undefined ? String(difficulty).trim() || 'Moderate' : cur.difficulty;
      const nextCpc = cpc !== undefined ? String(cpc).trim() || 'N/A' : cur.cpc;
      const nextIntent = intent !== undefined ? String(intent).trim() || 'Informational' : cur.intent;
      const nextStatus = status !== undefined ? String(status).trim() || 'Targeted' : cur.status;

      await pool.query(
        `UPDATE seo_keywords
         SET project_id = ?, keyword = ?, search_volume = ?, difficulty = ?, difficulty_score = ?, cpc = ?, intent = ?, status = ?
         WHERE id = ?`,
        [nextProjectId, nextKeyword, nextVolume, nextDifficulty, nextScore, nextCpc, nextIntent, nextStatus, id]
      );

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_KEYWORD_UPDATED', {
        keywordId: id,
        keyword: nextKeyword,
        status: nextStatus
      });

      return res.status(200).json({
        success: true,
        keyword: {
          id,
          projectId: nextProjectId,
          keyword: nextKeyword,
          searchVolume: nextVolume,
          difficulty: nextDifficulty,
          difficultyScore: nextScore,
          cpc: nextCpc,
          intent: nextIntent,
          status: nextStatus,
          createdAt: cur.created_at
        }
      });
    } catch (err) {
      console.error('[SeoController] adminUpdateKeyword error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to update SEO keyword.' });
    }
  }

  /**
   * DELETE /api/admin/seo/keywords/:id
   */
  static async adminDeleteKeyword(req, res) {
    try {
      const pool = SeoController._getPool();
      const { id } = req.params;

      const [result] = await pool.query('DELETE FROM seo_keywords WHERE id = ?', [id]);
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'SEO keyword not found.' });
      }

      await SeoController._writeAuditLog(pool, req, 'ADMIN_SEO_KEYWORD_DELETED', { keywordId: id });
      return res.status(200).json({ success: true, id });
    } catch (err) {
      console.error('[SeoController] adminDeleteKeyword error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to delete SEO keyword.' });
    }
  }
}

