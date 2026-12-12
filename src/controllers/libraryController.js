import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';
import fs from 'fs/promises';

const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const SAFE_ATTACHMENT_PATH_RE = /^\/api\/attachments\/[a-zA-Z0-9_-]+\/file$/;
const SAFE_MAILTO_RE = /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i;
const SAFE_TEL_RE = /^tel:[+\d().\-\s]{3,}$/i;

function isSafeLinkHref(url) {
  if (url === null || url === undefined || url === '') return true;
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (SAFE_MAILTO_RE.test(trimmed) || SAFE_TEL_RE.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeImageSrc(url) {
  if (url === null || url === undefined || url === '') return true;
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (SAFE_ATTACHMENT_PATH_RE.test(trimmed) || SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateTiptapNodeSafe(node) {
  if (!node || typeof node !== 'object') return true;
  if (node.type === 'image' && node.attrs) {
    if (!isSafeImageSrc(node.attrs.src)) return false;
    if (node.attrs.href && !isSafeLinkHref(node.attrs.href)) return false;
  }
  if (Array.isArray(node.marks)) {
    for (const m of node.marks) {
      if (m?.type === 'link' && m.attrs && !isSafeLinkHref(m.attrs.href)) {
        return false;
      }
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      if (!validateTiptapNodeSafe(child)) return false;
    }
  }
  return true;
}

function extractAttachmentIdsFromContent(content) {
  const ids = new Set();
  if (!content || typeof content !== 'string') return [];

  const collectFromStr = (str) => {
    if (typeof str !== 'string') return;
    const re = /\/api\/attachments\/([a-zA-Z0-9_-]+)\/file/g;
    let m;
    while ((m = re.exec(str)) !== null) {
      if (m[1]) ids.add(m[1]);
    }
  };

  try {
    const parsed = JSON.parse(content);
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.attrs) {
        collectFromStr(node.attrs.src);
        collectFromStr(node.attrs.href);
      }
      if (Array.isArray(node.marks)) {
        for (const mk of node.marks) {
          if (mk?.attrs?.href) collectFromStr(mk.attrs.href);
        }
      }
      if (Array.isArray(node.content)) {
        for (const ch of node.content) walk(ch);
      }
    };
    walk(parsed?.tiptapDoc);
  } catch {
    collectFromStr(content);
  }
  return Array.from(ids);
}

function validateWordProcessorContent(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
    return 'Word Processor document exceeds 2MB size limit.';
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return 'Invalid JSON format for Word Processor document.';
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || parsed.tiptapDoc?.type !== 'doc' || typeof parsed.pageSettings !== 'object') {
    return 'Malformed Word Processor payload: version 1, tiptapDoc, and pageSettings are required.';
  }
  if (!validateTiptapNodeSafe(parsed.tiptapDoc)) {
    return 'Unsafe URL detected in document links or images.';
  }
  return null;
}

export class LibraryController {
  /**
   * GET /api/library
   * Returns all saved library items for the authenticated user.
   */
  static async listItems(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(200).json({ success: true, items: [], count: 0 });
      }
      const userId = req.user.id;
      const { category, search } = req.query;

      let query = `
        SELECT id, user_id, folder_id, title, content_type, content, preview_text, source_metadata, tags, created_at, updated_at
        FROM library_items
        WHERE user_id = ?
      `;
      const params = [userId];

      if (category && category !== 'ALL') {
        query += ' AND content_type = ?';
        params.push(category);
      }

      if (search && search.trim()) {
        query += ' AND (title LIKE ? OR preview_text LIKE ? OR content LIKE ?)';
        const wild = `%${search.trim()}%`;
        params.push(wild, wild, wild);
      }

      query += ' ORDER BY updated_at DESC, created_at DESC';

      const [rows] = await pool.query(query, params);

      const items = rows.map((r) => {
        let sourceMetadata = null;
        let tags = [];
        try { sourceMetadata = JSON.parse(r.source_metadata); } catch {}
        try { tags = JSON.parse(r.tags) || []; } catch {}

        return {
          id: r.id,
          title: r.title,
          contentType: r.content_type,
          content: r.content,
          previewText: r.preview_text,
          folderId: r.folder_id,
          sourceMetadata,
          tags,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        };
      });

      return res.status(200).json({ success: true, items, count: items.length });
    } catch (err) {
      console.error('[LibraryController] listItems error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/library/:id
   */
  static async getItem(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const userId = req.user.id;
      const { id } = req.params;

      const [rows] = await pool.query(
        'SELECT * FROM library_items WHERE id = ? AND user_id = ?',
        [id, userId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Library item not found.' });
      }

      const r = rows[0];
      let sourceMetadata = null;
      let tags = [];
      try { sourceMetadata = JSON.parse(r.source_metadata); } catch {}
      try { tags = JSON.parse(r.tags); } catch {}

      return res.status(200).json({
        success: true,
        item: {
          id: r.id,
          title: r.title,
          contentType: r.content_type,
          content: r.content,
          previewText: r.preview_text,
          sourceMetadata,
          tags,
          createdAt: r.created_at,
          updatedAt: r.updated_at
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/library
   * Saves content into user's cloud library.
   */
  static async createItem(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const userId = req.user.id;
      const { title, contentType, content, previewText, sourceMetadata, tags, folderId } = req.body;

      if (!title || !content) {
        return res.status(400).json({ success: false, error: 'Title and content are required.' });
      }

      // Validate JSON structure and check module availability for chart assets
      if (contentType === 'CHART') {
        const [sett] = await pool.query(
          "SELECT setting_value FROM platform_settings WHERE setting_key = 'charts_module_enabled'"
        );
        if (sett.length > 0 && sett[0].setting_value === 'false') {
          const userRole = req.user?.role;
          if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN') {
            return res.status(403).json({
              success: false,
              error: 'EgoLytics BFOV Charts module is currently disabled by administrator.'
            });
          }
        }

        try {
          const parsed = typeof content === 'string' ? JSON.parse(content) : content;
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
            return res.status(400).json({ success: false, error: 'Malformed chart JSON: nodes and edges arrays are required.' });
          }
        } catch {
          return res.status(400).json({ success: false, error: 'Invalid JSON format for chart specification.' });
        }
      }

      if (contentType === 'OFFICE' && sourceMetadata?.officeSubtype === 'WORD_PROCESSOR') {
        const wpErr = validateWordProcessorContent(content);
        if (wpErr) {
          return res.status(400).json({ success: false, error: wpErr });
        }
      }

      if (folderId) {
        const [folderRows] = await pool.query(
          'SELECT id FROM library_folders WHERE id = ? AND user_id = ? LIMIT 1',
          [folderId, userId]
        );
        if (folderRows.length === 0) {
          return res.status(404).json({ success: false, error: 'Folder not found or unauthorized.' });
        }
      }

      const id = 'lib_' + crypto.randomBytes(6).toString('hex');
      const safePreview = previewText || content.slice(0, 160) + '...';
      let sanitizedMeta = sourceMetadata;
      if (contentType === 'IMAGE' && sanitizedMeta && typeof sanitizedMeta === 'object' && !Array.isArray(sanitizedMeta)) {
        const { filename: _f, promptId: _p, ...rest } = sanitizedMeta;
        sanitizedMeta = rest;
      }
      if (contentType === 'VIDEO' && sanitizedMeta && typeof sanitizedMeta === 'object' && !Array.isArray(sanitizedMeta)) {
        const { filename: _f, assetId: _a, engineStorageKey: _e, jobId: _j, ...rest } = sanitizedMeta;
        sanitizedMeta = rest;
      }
      const metaStr = sanitizedMeta ? JSON.stringify(sanitizedMeta) : null;
      const tagsStr = tags ? JSON.stringify(tags) : '[]';

      await pool.query(
        `INSERT INTO library_items (id, user_id, folder_id, title, content_type, content, preview_text, source_metadata, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, userId, folderId || null, title, contentType || 'TEXT', content, safePreview, metaStr, tagsStr]
      );

      const [createdRows] = await pool.query(
        'SELECT created_at, updated_at FROM library_items WHERE id = ? AND user_id = ?',
        [id, userId]
      );
      const createdAt = createdRows[0]?.created_at || new Date().toISOString();
      const updatedAt = createdRows[0]?.updated_at || createdAt;
      return res.status(201).json({
        success: true,
        item: {
          id,
          title,
          contentType: contentType || 'TEXT',
          content,
          previewText: safePreview,
          sourceMetadata: sanitizedMeta || null,
          tags: tags || [],
          createdAt,
          updatedAt
        }
      });
    } catch (err) {
      console.error('[LibraryController] createItem error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/library/:id
   */
  static async updateItem(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const userId = req.user.id;
      const { id } = req.params;
      const { title, content, previewText, folderId, sourceMetadata, tags, expectedUpdatedAt, forceOverwrite } = req.body;

      // Check existing item and verify chart module availability
      const [existing] = await pool.query('SELECT * FROM library_items WHERE id = ? AND user_id = ?', [id, userId]);
      if (existing.length === 0) {
        return res.status(404).json({ success: false, error: 'Library item not found or unauthorized.' });
      }

      // Server-side optimistic concurrency check against silent overwrites
      if (expectedUpdatedAt && !forceOverwrite && existing[0].updated_at) {
        const expectedMs = new Date(expectedUpdatedAt).getTime();
        const serverMs = new Date(existing[0].updated_at).getTime();
        if (Number.isFinite(expectedMs) && Number.isFinite(serverMs) && Math.abs(serverMs - expectedMs) > 1000) {
          return res.status(409).json({
            success: false,
            conflict: true,
            serverUpdatedAt: existing[0].updated_at,
            error: 'Document was modified in another session. Reload or confirm overwrite.'
          });
        }
      }

      if (existing[0].content_type === 'CHART') {
        const [sett] = await pool.query(
          "SELECT setting_value FROM platform_settings WHERE setting_key = 'charts_module_enabled'"
        );
        if (sett.length > 0 && sett[0].setting_value === 'false') {
          const userRole = req.user?.role;
          if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN') {
            return res.status(403).json({
              success: false,
              error: 'EgoLytics BFOV Charts module is currently disabled by administrator.'
            });
          }
        }
      }

      // Validate chart JSON only when updating a CHART item
      if (existing[0].content_type === 'CHART' && content) {
        try {
          const parsed = typeof content === 'string' ? JSON.parse(content) : content;
          if (parsed && typeof parsed === 'object') {
            if (parsed.nodes && !Array.isArray(parsed.nodes)) {
              return res.status(400).json({ success: false, error: 'Malformed chart JSON: nodes must be an array.' });
            }
            if (parsed.edges && !Array.isArray(parsed.edges)) {
              return res.status(400).json({ success: false, error: 'Malformed chart JSON: edges must be an array.' });
            }
          }
        } catch {
          return res.status(400).json({ success: false, error: 'Invalid JSON format for chart specification.' });
        }
      }

      // Validate Word Processor payload when updating a WORD_PROCESSOR OFFICE item
      if (existing[0].content_type === 'OFFICE' && content) {
        let existingMeta = null;
        try { existingMeta = JSON.parse(existing[0].source_metadata); } catch {}
        const targetSubtype = sourceMetadata?.officeSubtype || existingMeta?.officeSubtype;
        if (targetSubtype === 'WORD_PROCESSOR') {
          const wpErr = validateWordProcessorContent(content);
          if (wpErr) {
            return res.status(400).json({ success: false, error: wpErr });
          }
        }
      }

      const hasFolderId = Object.prototype.hasOwnProperty.call(req.body || {}, 'folderId');
      if (hasFolderId && folderId) {
        const [folderRows] = await pool.query(
          'SELECT id FROM library_folders WHERE id = ? AND user_id = ? LIMIT 1',
          [folderId, userId]
        );
        if (folderRows.length === 0) {
          return res.status(404).json({ success: false, error: 'Folder not found or unauthorized.' });
        }
      }

      let sanitizedMeta = sourceMetadata;
      if (existing[0].content_type === 'IMAGE' && sanitizedMeta && typeof sanitizedMeta === 'object' && !Array.isArray(sanitizedMeta)) {
        const { filename: _f, promptId: _p, ...rest } = sanitizedMeta;
        sanitizedMeta = rest;
      }
      if (existing[0].content_type === 'VIDEO' && sanitizedMeta && typeof sanitizedMeta === 'object' && !Array.isArray(sanitizedMeta)) {
        const { filename: _f, assetId: _a, engineStorageKey: _e, jobId: _j, ...rest } = sanitizedMeta;
        sanitizedMeta = rest;
      }
      const metaStr = sanitizedMeta !== undefined ? (sanitizedMeta ? JSON.stringify(sanitizedMeta) : null) : null;
      const tagsStr = tags !== undefined ? (tags ? JSON.stringify(tags) : '[]') : null;
      const [result] = await pool.query(
        `UPDATE library_items 
         SET title = COALESCE(?, title),
             content = COALESCE(?, content),
             preview_text = COALESCE(?, preview_text),
             folder_id = CASE WHEN ? = 1 THEN ? ELSE folder_id END,
             source_metadata = CASE WHEN ? IS NOT NULL THEN ? ELSE source_metadata END,
             tags = CASE WHEN ? IS NOT NULL THEN ? ELSE tags END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ?`,
        [
          title || null,
          content || null,
          previewText || null,
          hasFolderId ? 1 : 0,
          folderId || null,
          metaStr, metaStr,
          tagsStr, tagsStr,
          id,
          userId
        ]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Library item not found or unauthorized.' });
      }

      const [updatedRows] = await pool.query('SELECT updated_at FROM library_items WHERE id = ? AND user_id = ?', [id, userId]);
      return res.status(200).json({ success: true, id, updatedAt: updatedRows[0]?.updated_at || new Date().toISOString() });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/library/:id
   */
  static async deleteItem(req, res) {
    const pool = getPool();
    let conn = null;
    try {
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const userId = req.user.id;
      const { id } = req.params;

      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [existingRows] = await conn.query(
        'SELECT id, content_type, content FROM library_items WHERE id = ? AND user_id = ? FOR UPDATE',
        [id, userId]
      );
      if (existingRows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Library item not found or unauthorized.' });
      }

      const targetDoc = existingRows[0];
      const [result] = await conn.query(
        'DELETE FROM library_items WHERE id = ? AND user_id = ?',
        [id, userId]
      );
      if (result.affectedRows === 0) {
        await conn.rollback();
        return res.status(404).json({ success: false, error: 'Library item not found or unauthorized.' });
      }

      const filesToUnlink = [];
      if (targetDoc.content_type === 'OFFICE') {
        const candidateAttIds = extractAttachmentIdsFromContent(targetDoc.content);
        const touchedConvIds = new Set();

        for (const attId of candidateAttIds) {
          const [attRows] = await conn.query(
            `SELECT a.id, a.conversation_id, a.message_id, a.storage_path
             FROM attachments a
             JOIN conversations c ON a.conversation_id = c.id
             WHERE a.id = ? AND c.user_id = ?
             FOR UPDATE`,
            [attId, userId]
          );
          if (attRows.length === 0) continue;
          const att = attRows[0];

          // Preserve attachments linked to any chat message
          if (att.message_id !== null) continue;
          const [msgCntRows] = await conn.query(
            'SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?',
            [att.conversation_id]
          );
          if ((msgCntRows[0]?.cnt || 0) > 0) continue;

          // Preserve attachments still referenced by any remaining library document
          const needle = `/api/attachments/${attId}/file`;
          const [refRows] = await conn.query(
            'SELECT COUNT(*) AS cnt FROM library_items WHERE INSTR(content, ?) > 0',
            [needle]
          );
          if ((refRows[0]?.cnt || 0) > 0) continue;

          await conn.query('DELETE FROM attachments WHERE id = ?', [attId]);
          touchedConvIds.add(att.conversation_id);

          if (att.storage_path) {
            const [samePathRows] = await conn.query(
              'SELECT COUNT(*) AS cnt FROM attachments WHERE storage_path = ?',
              [att.storage_path]
            );
            if ((samePathRows[0]?.cnt || 0) === 0) {
              filesToUnlink.push(att.storage_path);
            }
          }
        }

        // Remove empty synthetic wp_media_* conversations once all attachments/messages are gone
        for (const convId of touchedConvIds) {
          if (!String(convId).startsWith('wp_media_')) continue;
          const [remAtt] = await conn.query(
            'SELECT COUNT(*) AS cnt FROM attachments WHERE conversation_id = ?',
            [convId]
          );
          const [remMsg] = await conn.query(
            'SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?',
            [convId]
          );
          if ((remAtt[0]?.cnt || 0) === 0 && (remMsg[0]?.cnt || 0) === 0) {
            await conn.query('DELETE FROM conversations WHERE id = ? AND user_id = ?', [convId, userId]);
          }
        }
      }

      await conn.commit();

      // Remove physical files only after DB transaction commits
      for (const filePath of filesToUnlink) {
        try {
          await fs.unlink(filePath);
        } catch {}
      }

      return res.status(200).json({ success: true, id });
    } catch (err) {
      if (conn) {
        try { await conn.rollback(); } catch {}
      }
      return res.status(500).json({ success: false, error: err.message });
    } finally {
      if (conn) conn.release();
    }
  }

  /**
   * Folders endpoints
   */
  static async listFolders(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(200).json({ success: true, folders: [] });
      }
      const userId = req.user.id;
      const [rows] = await pool.query('SELECT * FROM library_folders WHERE user_id = ? ORDER BY name ASC', [userId]);
      return res.status(200).json({ success: true, folders: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async createFolder(req, res) {
    try {
      const pool = getPool();
      if (req.user?.isGuest || !req.user?.id) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const userId = req.user.id;
      const { name, color } = req.body || {};
      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Folder name is required.' });
      }
      const cleanColor = (typeof color === 'string' && color.trim()) ? color.trim() : '#6E56CF';
      const id = 'fld_' + crypto.randomBytes(6).toString('hex');
      await pool.query(
        'INSERT INTO library_folders (id, user_id, name, color) VALUES (?, ?, ?, ?)',
        [id, userId, cleanName, cleanColor]
      );
      return res.status(201).json({
        success: true,
        folder: { id, name: cleanName, color: cleanColor, created_at: new Date().toISOString() }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

