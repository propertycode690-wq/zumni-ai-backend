import fs from 'fs';
import { getPrisma } from '../db/prisma.js';
import { verifyMediaToken } from '../services/social/publishMediaSigner.js';

/** Only these types are ever served through the public signed route. SVG/HTML/XML and everything else are refused. */
export const PUBLIC_MEDIA_MIME_ALLOWLIST = new Set(['image/jpeg', 'image/png', 'image/gif', 'video/mp4', 'video/quicktime']);

export function parseRangeHeader(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid';
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'invalid';
  return { start, end };
}

export class PublicMediaController {
  /**
   * GET|HEAD /api/public/media/:token/:filename?
   * Unauthenticated by design (Meta cannot log in); access is granted solely by a valid, unexpired, server-signed token.
   */
  static async serve(req, res) {
    const notFound = () => res.status(404).json({ success: false, error: 'Not found' });
    try {
      const verified = verifyMediaToken(req.params.token);
      if (!verified) return notFound();

      const row = await getPrisma().attachments.findUnique({ where: { id: verified.attachmentId } });
      if (!row) return notFound();

      const mime = String(row.mime_type || '').toLowerCase();
      if (!PUBLIC_MEDIA_MIME_ALLOWLIST.has(mime)) return notFound();
      if (!row.storage_path || !fs.existsSync(row.storage_path)) return notFound();

      const size = fs.statSync(row.storage_path).size;
      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Disposition', 'inline');

      const range = parseRangeHeader(req.headers.range, size);
      if (range === 'invalid') {
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(row.storage_path, { start: range.start, end: range.end }).pipe(res);
      }
      res.setHeader('Content-Length', String(size));
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(row.storage_path).pipe(res);
    } catch {
      return res.status(500).json({ success: false, error: 'Media unavailable' });
    }
  }
}
