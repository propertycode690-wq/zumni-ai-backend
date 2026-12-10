import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getPool } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { VideoStorageService } from './videoStorageService.js';
import { createVideoStreamToken } from './videoService.js';

const execFileAsync = promisify(execFile);

export const ALLOWED_EXPORT_RESOLUTIONS = new Set(['480p', '720p', '1080p']);
export const ALLOWED_EXPORT_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1']);
export const ALLOWED_EXPORT_FPS = new Set([16, 24, 30]);

export const EXPORT_DIMENSION_MAP = {
  '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [624, 624] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960] },
  '1080p': { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] }
};

export class VideoProjectError extends Error {
  constructor(message, statusCode = 400, code = 'VIDEO_PROJECT_ERROR') {
    super(message);
    this.name = 'VideoProjectError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function checkLocalFfmpegAvailability() {
  const ffmpegBin = process.env.FFMPEG_PATH || config.video?.ffmpegPath || 'ffmpeg';
  const ffprobeBin = process.env.FFPROBE_PATH || config.video?.ffprobePath || 'ffprobe';
  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  try {
    await execFileAsync(ffmpegBin, ['-version'], { timeout: 3000 });
    ffmpegAvailable = true;
  } catch {}
  try {
    await execFileAsync(ffprobeBin, ['-version'], { timeout: 3000 });
    ffprobeAvailable = true;
  } catch {}
  return { ffmpegAvailable, ffprobeAvailable };
}

export async function checkVideoSchemaReady() {
  const pool = getPool();
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS cnt
       FROM information_schema.tables
       WHERE table_schema = DATABASE()
         AND table_name IN ('video_projects', 'video_assets', 'video_jobs', 'video_exports')`
    );
    return Number(rows[0]?.cnt || 0) === 4;
  } catch {
    return false;
  }
}

function handleSchemaError(err) {
  if (err?.code === 'ER_NO_SUCH_TABLE') {
    throw new VideoProjectError(
      'Video Studio database migration (010_video_studio_schema.sql) has not been applied yet. Take a database backup and apply migration 010 first.',
      503,
      'MIGRATION_010_REQUIRED'
    );
  }
  throw err;
}

export const VideoProjectService = {
  formatAssetRow(row, userId) {
    let meta = {};
    try {
      meta = row.metadata_json ? JSON.parse(row.metadata_json) : {};
    } catch {}
    const st = createVideoStreamToken(row.id, userId);
    const isVideo = ['uploaded_video', 'generated_video', 'exported_video'].includes(row.asset_role);
    return {
      id: row.id,
      projectId: row.project_id,
      libraryItemId: row.library_item_id,
      assetRole: row.asset_role,
      kind:
        row.asset_role === 'generated_video'
          ? 'generated'
          : row.asset_role === 'exported_video'
          ? 'exported'
          : 'uploaded',
      title: row.title,
      storageProvider: row.storage_provider,
      storageKey: row.storage_key,
      originalName: row.original_name,
      mimeType: row.mime_type,
      sizeBytes: Number(row.file_size || 0),
      width: row.width !== null ? Number(row.width) : null,
      height: row.height !== null ? Number(row.height) : null,
      fps: row.fps !== null ? Number(row.fps) : null,
      durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
      codec: row.codec || null,
      metadataSource: row.metadata_source || 'none',
      metadata: meta,
      createdAt: row.created_at,
      streamUrl: isVideo
        ? `/api/videos/assets/${encodeURIComponent(row.id)}/stream${st ? `?st=${encodeURIComponent(st)}` : ''}`
        : null,
      thumbnailUrl: meta.thumbnailKey
        ? `/api/videos/assets/${encodeURIComponent(row.id)}/thumbnail${st ? `?st=${encodeURIComponent(st)}` : ''}`
        : null
    };
  },

  formatProjectRow(row, extras = {}) {
    let editConfig = null;
    try {
      editConfig = row.edit_config_json ? JSON.parse(row.edit_config_json) : null;
    } catch {}
    return {
      id: row.id,
      title: row.title,
      description: row.description || '',
      status: row.status,
      activeAssetId: row.active_asset_id || null,
      editConfig: editConfig || {
        trimStartSec: 0,
        trimEndSec: null,
        resolution: '480p',
        aspectRatio: '16:9',
        fps: 24
      },
      assetCount: Number(row.asset_count ?? extras.assetCount ?? 0),
      exportCount: Number(row.export_count ?? extras.exportCount ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  },

  formatExportRow(row, userId) {
    const isCompleted = row.status === 'completed' && Boolean(row.output_asset_id);
    return {
      id: row.id,
      projectId: row.project_id,
      sourceAssetId: row.source_asset_id,
      outputAssetId: row.output_asset_id,
      trimStartSec: Number(row.trim_start_sec || 0),
      trimEndSec: row.trim_end_sec !== null ? Number(row.trim_end_sec) : null,
      resolution: row.resolution,
      aspectRatio: row.aspect_ratio,
      fps: Number(row.fps),
      outputFormat: row.output_format,
      status: row.status,
      progress: Number(row.progress || 0),
      errorMessage: row.error_message || null,
      downloadCount: Number(row.download_count || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      downloadUrl: isCompleted
        ? `/api/videos/exports/${encodeURIComponent(row.id)}/download`
        : null,
      outputStreamUrl: isCompleted
        ? `/api/videos/assets/${encodeURIComponent(row.output_asset_id)}/stream${(() => {
            const st = createVideoStreamToken(row.output_asset_id, userId);
            return st ? `?st=${encodeURIComponent(st)}` : '';
          })()}`
        : null
    };
  },

  async ensureLegacyAssetsSynced(userId) {
    const pool = getPool();
    try {
      await pool.query(
        `INSERT IGNORE INTO video_assets (
          id, user_id, project_id, library_item_id, asset_role, title,
          storage_provider, storage_key, original_name, mime_type, file_size,
          width, height, fps, duration_seconds, codec, metadata_source, metadata_json, created_at
        )
        SELECT
          CONVERT(li.id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          CONVERT(li.user_id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          NULL,
          CONVERT(li.id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.kind')) = 'generated' THEN 'generated_video' ELSE 'uploaded_video' END,
          CONVERT(li.title USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          'local',
          CONVERT(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.filename')), li.id) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          CONVERT(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.filename')) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          CONVERT(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.mimeType')), 'video/mp4') USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.sizeBytes')) AS UNSIGNED), 0),
          CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.width')), 'null') AS UNSIGNED),
          CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.height')), 'null') AS UNSIGNED),
          CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.fps')), 'null') AS DECIMAL(6,2)),
          CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.durationSeconds')), 'null') AS DECIMAL(10,3)),
          CONVERT(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.codec')) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
          CASE WHEN JSON_EXTRACT(li.source_metadata, '$.width') IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.width')) != 'null' THEN 'ffprobe' ELSE 'magic-bytes' END,
          li.source_metadata,
          li.created_at
        FROM library_items li
        WHERE li.user_id = ? AND li.content_type = 'VIDEO'`,
        [userId]
      );
    } catch (err) {
      handleSchemaError(err);
    }
  },

  validateEditConfig(rawConfig, sourceDuration = null) {
    const cfg = rawConfig || {};
    const trimStartSec = Number(cfg.trimStartSec ?? 0);
    const trimEndSec =
      cfg.trimEndSec === null || cfg.trimEndSec === undefined || cfg.trimEndSec === ''
        ? null
        : Number(cfg.trimEndSec);
    const resolution = String(cfg.resolution || '480p');
    const aspectRatio = String(cfg.aspectRatio || '16:9');
    const fps = Number(cfg.fps || 24);

    if (!Number.isFinite(trimStartSec) || trimStartSec < 0) {
      throw new VideoProjectError('trimStartSec must be a non-negative number.');
    }
    if (trimEndSec !== null) {
      if (!Number.isFinite(trimEndSec) || trimEndSec <= trimStartSec) {
        throw new VideoProjectError('trimEndSec must be greater than trimStartSec.');
      }
      if (sourceDuration !== null && sourceDuration > 0 && trimEndSec > sourceDuration + 0.05) {
        throw new VideoProjectError(`trimEndSec (${trimEndSec}s) exceeds video duration (${sourceDuration}s).`);
      }
    }
    if (sourceDuration !== null && sourceDuration > 0 && trimStartSec >= sourceDuration) {
      throw new VideoProjectError(`trimStartSec (${trimStartSec}s) must be less than video duration (${sourceDuration}s).`);
    }
    if (!ALLOWED_EXPORT_RESOLUTIONS.has(resolution)) {
      throw new VideoProjectError(`Unsupported output resolution '${resolution}'. Allowed: 480p, 720p, 1080p.`);
    }
    if (!ALLOWED_EXPORT_ASPECT_RATIOS.has(aspectRatio)) {
      throw new VideoProjectError(`Unsupported aspect ratio '${aspectRatio}'. Allowed: 16:9, 9:16, 1:1.`);
    }
    if (!ALLOWED_EXPORT_FPS.has(fps)) {
      throw new VideoProjectError(`Unsupported FPS preset '${fps}'. Allowed: 16, 24, 30.`);
    }

    return { trimStartSec, trimEndSec, resolution, aspectRatio, fps };
  },

  async createProject(userId, { title, description = '' }) {
    const trimmed = String(title || '').trim();
    if (trimmed.length < 2 || trimmed.length > 200) {
      throw new VideoProjectError('Project title must be between 2 and 200 characters.');
    }

    const pool = getPool();
    const id = `vproj_${crypto.randomBytes(8).toString('hex')}`;
    const defaultEditConfig = {
      trimStartSec: 0,
      trimEndSec: null,
      resolution: '480p',
      aspectRatio: '16:9',
      fps: 24
    };

    try {
      await pool.query(
        `INSERT INTO video_projects (id, user_id, title, description, status, edit_config_json)
         VALUES (?, ?, ?, ?, 'DRAFT', ?)`,
        [id, userId, trimmed, String(description || '').trim() || null, JSON.stringify(defaultEditConfig)]
      );
      const [rows] = await pool.query('SELECT * FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1', [id, userId]);
      return this.formatProjectRow(rows[0], { assetCount: 0, exportCount: 0 });
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async listProjects(userId) {
    const pool = getPool();
    try {
      const [rows] = await pool.query(
        `SELECT vp.*,
           (SELECT COUNT(*) FROM video_assets va WHERE va.project_id = vp.id) AS asset_count,
           (SELECT COUNT(*) FROM video_exports ve WHERE ve.project_id = vp.id) AS export_count
         FROM video_projects vp
         WHERE vp.user_id = ?
         ORDER BY vp.updated_at DESC
         LIMIT 100`,
        [userId]
      );
      return rows.map((r) => this.formatProjectRow(r));
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async getProjectDetail(userId, projectId) {
    const pool = getPool();
    try {
      const [projRows] = await pool.query(
        `SELECT * FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (projRows.length === 0) {
        return null;
      }

      const [assetRows] = await pool.query(
        `SELECT * FROM video_assets WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC`,
        [projectId, userId]
      );
      const [jobRows] = await pool.query(
        `SELECT * FROM video_jobs WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`,
        [projectId, userId]
      );
      const [exportRows] = await pool.query(
        `SELECT * FROM video_exports WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`,
        [projectId, userId]
      );

      return {
        project: this.formatProjectRow(projRows[0], {
          assetCount: assetRows.length,
          exportCount: exportRows.length
        }),
        assets: assetRows.map((a) => this.formatAssetRow(a, userId)),
        jobs: jobRows.map((j) => ({
          id: j.id,
          jobType: j.job_type,
          modelName: j.model_name,
          prompt: j.prompt,
          status: j.status,
          progress: Number(j.progress || 0),
          statusMessage: j.status_message,
          errorMessage: j.error_message,
          outputAssetId: j.output_asset_id,
          createdAt: j.created_at,
          completedAt: j.completed_at
        })),
        exports: exportRows.map((e) => this.formatExportRow(e, userId))
      };
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async updateProject(userId, projectId, updates) {
    const pool = getPool();
    try {
      const [existingRows] = await pool.query(
        `SELECT * FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (existingRows.length === 0) return null;

      const current = existingRows[0];
      const nextTitle =
        updates.title !== undefined ? String(updates.title).trim() : current.title;
      if (nextTitle.length < 2 || nextTitle.length > 200) {
        throw new VideoProjectError('Project title must be between 2 and 200 characters.');
      }

      const nextDesc =
        updates.description !== undefined
          ? (String(updates.description || '').trim() || null)
          : current.description;

      let nextActiveAssetId = current.active_asset_id;
      let sourceDuration = null;
      if (updates.activeAssetId !== undefined) {
        if (updates.activeAssetId === null || updates.activeAssetId === '') {
          nextActiveAssetId = null;
        } else {
          const [assetRows] = await pool.query(
            `SELECT id, duration_seconds FROM video_assets WHERE id = ? AND user_id = ? LIMIT 1`,
            [updates.activeAssetId, userId]
          );
          if (assetRows.length === 0) {
            throw new VideoProjectError('Selected active asset not found.', 404, 'ASSET_NOT_FOUND');
          }
          nextActiveAssetId = assetRows[0].id;
          sourceDuration = assetRows[0].duration_seconds !== null ? Number(assetRows[0].duration_seconds) : null;
        }
      } else if (nextActiveAssetId) {
        const [assetRows] = await pool.query(
          `SELECT duration_seconds FROM video_assets WHERE id = ? AND user_id = ? LIMIT 1`,
          [nextActiveAssetId, userId]
        );
        if (assetRows[0]?.duration_seconds !== null && assetRows[0]?.duration_seconds !== undefined) {
          sourceDuration = Number(assetRows[0].duration_seconds);
        }
      }

      let nextEditConfigJson = current.edit_config_json;
      if (updates.editConfig !== undefined) {
        const validated = this.validateEditConfig(updates.editConfig, sourceDuration);
        nextEditConfigJson = JSON.stringify(validated);
      }

      await pool.query(
        `UPDATE video_projects
         SET title = ?, description = ?, active_asset_id = ?, edit_config_json = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ?`,
        [nextTitle, nextDesc, nextActiveAssetId, nextEditConfigJson, projectId, userId]
      );

      const detail = await this.getProjectDetail(userId, projectId);
      return detail?.project || null;
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async deleteProject(userId, projectId) {
    const pool = getPool();
    const conn = await pool.getConnection();
    let filesToDelete = [];

    try {
      await conn.beginTransaction();

      const [projRows] = await conn.query(
        `SELECT id FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (projRows.length === 0) {
        await conn.rollback();
        return false;
      }

      const [assetRows] = await conn.query(
        `SELECT id, storage_provider, storage_key, library_item_id FROM video_assets WHERE project_id = ? AND user_id = ?`,
        [projectId, userId]
      );

      const seenKeys = new Set();
      for (const a of assetRows) {
        const dedupeKey = `${a.storage_provider}:${a.storage_key}`;
        if (seenKeys.has(dedupeKey)) continue;
        // Only delete storage file if no asset outside this deleted project references the same storage_key
        const [sharedRefs] = await conn.query(
          `SELECT COUNT(*) AS cnt FROM video_assets WHERE storage_key = ? AND (project_id IS NULL OR project_id != ?)`,
          [a.storage_key, projectId]
        );
        const [libRefs] = a.library_item_id
          ? await conn.query(`SELECT COUNT(*) AS cnt FROM library_items WHERE id = ? AND user_id = ?`, [a.library_item_id, userId])
          : [[{ cnt: 0 }]];
        if ((sharedRefs[0]?.cnt || 0) === 0 && (libRefs[0]?.cnt || 0) === 0) {
          seenKeys.add(dedupeKey);
          filesToDelete.push({ storageProvider: a.storage_provider, storageKey: a.storage_key });
        }
      }

      await conn.query(`DELETE FROM video_projects WHERE id = ? AND user_id = ?`, [projectId, userId]);
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch {}
      handleSchemaError(err);
    } finally {
      conn.release();
    }

    for (const f of filesToDelete) {
      await VideoStorageService.deleteAsset(f);
    }
    return true;
  },

  async listProjectAssets(userId, projectId) {
    const pool = getPool();
    try {
      const [proj] = await pool.query(
        `SELECT id FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (proj.length === 0) return null;

      const [rows] = await pool.query(
        `SELECT * FROM video_assets WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC`,
        [projectId, userId]
      );
      return rows.map((r) => this.formatAssetRow(r, userId));
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async attachExistingAssetToProject(userId, projectId, assetId) {
    const pool = getPool();
    try {
      await this.ensureLegacyAssetsSynced(userId);
      const [proj] = await pool.query(
        `SELECT id, active_asset_id FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (proj.length === 0) {
        throw new VideoProjectError('Video project not found.', 404, 'PROJECT_NOT_FOUND');
      }

      const [existing] = await pool.query(
        `SELECT * FROM video_assets WHERE id = ? AND user_id = ? LIMIT 1`,
        [assetId, userId]
      );
      if (existing.length === 0) {
        throw new VideoProjectError('Video asset not found.', 404, 'ASSET_NOT_FOUND');
      }

      const src = existing[0];
      if (src.project_id === projectId) {
        return this.formatAssetRow(src, userId);
      }

      // If asset wasn't attached to any project yet, attach in-place; otherwise create a project reference row
      if (!src.project_id) {
        await pool.query(
          `UPDATE video_assets SET project_id = ? WHERE id = ? AND user_id = ?`,
          [projectId, src.id, userId]
        );
        if (!proj[0].active_asset_id) {
          await pool.query(
            `UPDATE video_projects SET active_asset_id = ?, status = 'ACTIVE' WHERE id = ? AND user_id = ?`,
            [src.id, projectId, userId]
          );
        }
        const [updated] = await pool.query(`SELECT * FROM video_assets WHERE id = ?`, [src.id]);
        return this.formatAssetRow(updated[0], userId);
      }

      const newId = `vid_${crypto.randomBytes(8).toString('hex')}`;
      await pool.query(
        `INSERT INTO video_assets (
          id, user_id, project_id, library_item_id, asset_role, title,
          storage_provider, storage_key, original_name, mime_type, file_size,
          width, height, fps, duration_seconds, codec, metadata_source, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId, userId, projectId, src.library_item_id, src.asset_role, src.title,
          src.storage_provider, src.storage_key, src.original_name, src.mime_type, src.file_size,
          src.width, src.height, src.fps, src.duration_seconds, src.codec, src.metadata_source, src.metadata_json
        ]
      );
      if (!proj[0].active_asset_id) {
        await pool.query(
          `UPDATE video_projects SET active_asset_id = ?, status = 'ACTIVE' WHERE id = ? AND user_id = ?`,
          [newId, projectId, userId]
        );
      }
      const [inserted] = await pool.query(`SELECT * FROM video_assets WHERE id = ?`, [newId]);
      return this.formatAssetRow(inserted[0], userId);
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async createProjectAssetRecord(params) {
    const pool = getPool();
    const id = params.id || `vid_${crypto.randomBytes(8).toString('hex')}`;
    try {
      await pool.query(
        `INSERT INTO video_assets (
          id, user_id, project_id, library_item_id, asset_role, title,
          storage_provider, storage_key, original_name, mime_type, file_size,
          width, height, fps, duration_seconds, codec, metadata_source, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          params.userId,
          params.projectId || null,
          params.libraryItemId || null,
          params.assetRole,
          String(params.title || 'Video Asset').slice(0, 250),
          params.storageProvider || 'local',
          params.storageKey,
          params.originalName || null,
          params.mimeType || 'video/mp4',
          params.sizeBytes || 0,
          params.width ?? null,
          params.height ?? null,
          params.fps ?? null,
          params.durationSeconds ?? null,
          params.codec ?? null,
          params.metadataSource || 'none',
          params.metadata ? JSON.stringify(params.metadata) : null
        ]
      );

      if (params.projectId && ['uploaded_video', 'generated_video'].includes(params.assetRole)) {
        await pool.query(
          `UPDATE video_projects
           SET active_asset_id = COALESCE(active_asset_id, ?),
               status = CASE WHEN status = 'DRAFT' THEN 'ACTIVE' ELSE status END
           WHERE id = ? AND user_id = ?`,
          [id, params.projectId, params.userId]
        );
      }

      const [rows] = await pool.query(`SELECT * FROM video_assets WHERE id = ?`, [id]);
      return this.formatAssetRow(rows[0], params.userId);
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async deleteProjectAsset(userId, projectId, assetId) {
    const pool = getPool();
    const conn = await pool.getConnection();
    let deleteFileTarget = null;

    try {
      await conn.beginTransaction();
      const [rows] = await conn.query(
        `SELECT * FROM video_assets WHERE id = ? AND project_id = ? AND user_id = ? LIMIT 1`,
        [assetId, projectId, userId]
      );
      if (rows.length === 0) {
        await conn.rollback();
        return false;
      }

      const asset = rows[0];
      await conn.query(
        `UPDATE video_projects SET active_asset_id = NULL WHERE id = ? AND user_id = ? AND active_asset_id = ?`,
        [projectId, userId, assetId]
      );

      const [shared] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM video_assets WHERE storage_key = ? AND id != ?`,
        [asset.storage_key, assetId]
      );
      const [libRefs] = asset.library_item_id
        ? await conn.query(`SELECT COUNT(*) AS cnt FROM library_items WHERE id = ? AND user_id = ?`, [asset.library_item_id, userId])
        : [[{ cnt: 0 }]];

      await conn.query(`DELETE FROM video_assets WHERE id = ? AND project_id = ? AND user_id = ?`, [
        assetId,
        projectId,
        userId
      ]);
      await conn.commit();

      if ((shared[0]?.cnt || 0) === 0 && (libRefs[0]?.cnt || 0) === 0) {
        deleteFileTarget = { storageProvider: asset.storage_provider, storageKey: asset.storage_key };
      }
    } catch (err) {
      try { await conn.rollback(); } catch {}
      handleSchemaError(err);
    } finally {
      conn.release();
    }

    if (deleteFileTarget) {
      await VideoStorageService.deleteAsset(deleteFileTarget);
    }
    return true;
  },

  async listProjectExports(userId, projectId) {
    const pool = getPool();
    try {
      const [proj] = await pool.query(
        `SELECT id FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (proj.length === 0) return null;

      const [rows] = await pool.query(
        `SELECT * FROM video_exports WHERE project_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 50`,
        [projectId, userId]
      );
      return rows.map((r) => this.formatExportRow(r, userId));
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async getExportRecord(userId, exportId) {
    const pool = getPool();
    try {
      const [rows] = await pool.query(
        `SELECT * FROM video_exports WHERE id = ? AND user_id = ? LIMIT 1`,
        [exportId, userId]
      );
      if (rows.length === 0) return null;
      return rows[0];
    } catch (err) {
      handleSchemaError(err);
    }
  },

  async incrementExportDownload(exportId) {
    const pool = getPool();
    try {
      await pool.query(`UPDATE video_exports SET download_count = download_count + 1 WHERE id = ?`, [exportId]);
    } catch {}
  },

  async assertOwnedProjectIfProvided(userId, rawProjectId) {
    if (!rawProjectId || typeof rawProjectId !== 'string' || !rawProjectId.trim()) {
      return null;
    }
    const projectId = rawProjectId.trim();
    const pool = getPool();
    try {
      const [rows] = await pool.query(
        `SELECT id FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
        [projectId, userId]
      );
      if (rows.length === 0) {
        throw new VideoProjectError('Selected video project not found.', 404, 'PROJECT_NOT_FOUND');
      }
      return rows[0].id;
    } catch (err) {
      if (err instanceof VideoProjectError) throw err;
      if (err?.code === 'ER_NO_SUCH_TABLE') {
        return null;
      }
      throw err;
    }
  },

  async recordGenerationJob({
    jobId,
    userId,
    projectId = null,
    jobType,
    modelName,
    prompt,
    negativePrompt = null,
    params = null
  }) {
    const pool = getPool();
    try {
      await pool.query(
        `INSERT IGNORE INTO video_jobs (
          id, user_id, project_id, job_type, model_name, prompt, negative_prompt, params_json,
          gateway_job_id, status, progress, status_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)`,
        [
          jobId,
          userId,
          projectId || null,
          jobType,
          modelName,
          prompt,
          negativePrompt,
          params ? JSON.stringify(params) : null,
          jobId,
          'Queued on Video AI Engine'
        ]
      );
    } catch (err) {
      if (err?.code !== 'ER_NO_SUCH_TABLE') {
        console.warn('[VideoProjectService] Could not record video_jobs row:', err.message);
      }
    }
  },

  async updateGenerationJob(jobId, userId, updates = {}) {
    const pool = getPool();
    try {
      const status = updates.status || 'queued';
      const progress = Number(updates.progress ?? 0);
      const statusMessage = updates.statusMessage ?? null;
      const errorMessage = updates.errorMessage ?? null;
      const outputAssetId = updates.outputAssetId ?? null;
      const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';

      await pool.query(
        `UPDATE video_jobs
         SET status = ?,
             progress = ?,
             status_message = COALESCE(?, status_message),
             error_message = COALESCE(?, error_message),
             output_asset_id = COALESCE(?, output_asset_id),
             completed_at = CASE WHEN ? = 1 AND completed_at IS NULL THEN CURRENT_TIMESTAMP ELSE completed_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ?`,
        [
          status,
          progress,
          statusMessage,
          errorMessage,
          outputAssetId,
          isTerminal ? 1 : 0,
          jobId,
          userId
        ]
      );
    } catch (err) {
      if (err?.code !== 'ER_NO_SUCH_TABLE') {
        console.warn('[VideoProjectService] Could not update video_jobs row:', err.message);
      }
    }
  }
};
