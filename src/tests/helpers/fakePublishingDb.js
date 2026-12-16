// In-memory fake DB for the publisher/auto-publisher tests. It interprets ONLY the exact SQL shapes those services issue.
// No network, no real database. Shared by socialPublishingPhase2.test.js and socialAutoPublishPhase3.test.js.

const toMs = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  const s = String(v);
  return new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`).getTime();
};

export function makeDb({ metaCap = true, pubTable = true, postCols = true } = {}) {
  const db = { posts: [], accounts: [], pubs: [], locks: {}, log: [], seq: 0 };
  db.query = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    db.log.push({ sql: text, params });

    if (text.includes('information_schema.COLUMNS')) {
      if (text.includes("TABLE_NAME = 'social_accounts'")) {
        return [metaCap ? Array.from({ length: 6 }, (_, i) => ({ COLUMN_NAME: `c${i}` })) : []];
      }
      const rows = [];
      if (pubTable) rows.push({ TABLE_NAME: 'social_post_publications', COLUMN_NAME: 'id' });
      if (postCols) for (const c of ['published_at', 'publish_error', 'publish_results_json', 'target_accounts_json']) rows.push({ TABLE_NAME: 'social_posts', COLUMN_NAME: c });
      return [rows];
    }
    if (text === 'SELECT * FROM social_posts WHERE id = ?') return [db.posts.filter((p) => p.id === params[0])];
    if (text === 'SELECT * FROM social_posts WHERE id = ? AND user_id = ?') return [db.posts.filter((p) => p.id === params[0] && p.user_id === params[1])];
    if (text === 'SELECT * FROM social_accounts WHERE id = ? AND user_id = ?') return [db.accounts.filter((a) => a.id === params[0] && a.user_id === params[1])];
    if (text === 'SELECT id FROM social_accounts WHERE id = ? AND user_id = ? AND platform = ?') {
      return [db.accounts.filter((a) => a.id === params[0] && a.user_id === params[1] && a.platform === params[2]).map((a) => ({ id: a.id }))];
    }

    if (text.startsWith('INSERT IGNORE INTO social_post_publications')) {
      const [id, post_id, user_id, account_id, platform, account_label, trigger_source] = params;
      if (db.pubs.some((p) => p.post_id === post_id && p.account_id === account_id)) return [{ affectedRows: 0 }];
      db.pubs.push({
        id, post_id, user_id, account_id, platform, account_label, status: 'PENDING', external_post_id: null, external_post_url: null,
        container_id: null, error_code: null, error_message: null, retryable: 0, attempt_count: 0, last_attempt_at: null,
        claimed_until: null, next_retry_at: null, trigger_source: trigger_source || null, published_at: null, created_at: new Date(Date.now() + ++db.seq)
      });
      return [{ affectedRows: 1 }];
    }
    // Automatic claim (honours backoff / retryable / max attempts)
    if (text.startsWith("UPDATE social_post_publications SET status = 'PUBLISHING'") && text.includes("trigger_source = 'AUTO'")) {
      const [inc, now, until, post_id, account_id, user_id, nowA, max, nowB] = params;
      const row = db.pubs.find((p) => p.post_id === post_id && p.account_id === account_id && p.user_id === user_id);
      const ok = row && (row.status === 'PENDING'
        || (row.status === 'FAILED' && row.retryable === 1 && row.next_retry_at && toMs(row.next_retry_at) <= toMs(nowA) && row.attempt_count < max)
        || (row.status === 'PROCESSING' && (!row.claimed_until || toMs(row.claimed_until) < toMs(nowB))));
      if (!ok) return [{ affectedRows: 0 }];
      const actualInc = row.status === 'PROCESSING' ? 0 : inc;
      Object.assign(row, { status: 'PUBLISHING', attempt_count: row.attempt_count + actualInc, last_attempt_at: now, claimed_until: until, trigger_source: 'AUTO' });
      return [{ affectedRows: 1 }];
    }
    // Manual claim
    if (text.startsWith("UPDATE social_post_publications SET status = 'PUBLISHING'")) {
      const [inc, now, until, post_id, account_id, user_id, nowA, nowB] = params;
      const row = db.pubs.find((p) => p.post_id === post_id && p.account_id === account_id && p.user_id === user_id);
      const ok = row && (row.status === 'PENDING' || row.status === 'FAILED'
        || (row.status === 'PROCESSING' && (!row.claimed_until || toMs(row.claimed_until) < toMs(nowA)))
        || (row.status === 'PUBLISHING' && toMs(row.claimed_until) < toMs(nowB)));
      if (!ok) return [{ affectedRows: 0 }];
      Object.assign(row, { status: 'PUBLISHING', attempt_count: row.attempt_count + inc, last_attempt_at: now, claimed_until: until });
      return [{ affectedRows: 1 }];
    }
    if (text.includes("error_code = 'ATTEMPT_INTERRUPTED'") && text.startsWith('UPDATE social_post_publications')) {
      const [now, post_id, user_id, nowB] = params;
      let n = 0;
      for (const r of db.pubs) {
        if (r.post_id === post_id && r.user_id === user_id && r.status === 'PUBLISHING' && toMs(r.claimed_until) < toMs(nowB)) {
          const ig = r.platform === 'instagram';
          Object.assign(r, { status: 'FAILED', error_code: 'ATTEMPT_INTERRUPTED', retryable: ig ? 1 : 0, next_retry_at: ig ? now : null, claimed_until: null, error_message: 'interrupted' });
          n += 1;
        }
      }
      return [{ affectedRows: n }];
    }
    if (text.startsWith("UPDATE social_post_publications SET status = 'FAILED', retryable = 0, claimed_until = NULL, next_retry_at = NULL, error_code = 'ACCOUNT_REMOVED'")) {
      const [post_id, account_id, user_id] = params;
      let n = 0;
      for (const r of db.pubs) {
        if (r.post_id === post_id && r.account_id === account_id && r.user_id === user_id && r.status !== 'PUBLISHED') {
          Object.assign(r, { status: 'FAILED', retryable: 0, claimed_until: null, next_retry_at: null, error_code: 'ACCOUNT_REMOVED', error_message: 'This connected account was disconnected or removed.' });
          n += 1;
        }
      }
      return [{ affectedRows: n }];
    }
    if (text.startsWith("UPDATE social_post_publications SET status = 'FAILED', retryable = 0")) {
      const [code, message, post_id, now] = params;
      let n = 0;
      for (const r of db.pubs) {
        const eligible = ['PENDING', 'PROCESSING'].includes(r.status)
          || (r.status === 'FAILED' && r.retryable === 1)
          || (r.status === 'PUBLISHING' && r.claimed_until && now && toMs(r.claimed_until) < toMs(now));
        if (r.post_id === post_id && eligible) {
          Object.assign(r, { status: 'FAILED', retryable: 0, claimed_until: null, next_retry_at: null, error_code: code, error_message: message });
          n += 1;
        }
      }
      return [{ affectedRows: n }];
    }
    if (text === 'SELECT * FROM social_post_publications WHERE post_id = ? AND account_id = ? AND user_id = ? LIMIT 1') {
      return [db.pubs.filter((p) => p.post_id === params[0] && p.account_id === params[1] && p.user_id === params[2]).map((r) => ({ ...r }))];
    }
    if (text === 'SELECT * FROM social_post_publications WHERE post_id = ? AND user_id = ?') {
      return [db.pubs.filter((p) => p.post_id === params[0] && p.user_id === params[1]).map((r) => ({ ...r }))];
    }
    if (text === 'SELECT * FROM social_post_publications WHERE post_id = ? ORDER BY created_at ASC') {
      return [db.pubs.filter((p) => p.post_id === params[0]).sort((a, b) => a.created_at - b.created_at).map((r) => ({ ...r }))];
    }
    if (text === 'SELECT * FROM social_post_publications WHERE id = ?') return [db.pubs.filter((p) => p.id === params[0]).map((r) => ({ ...r }))];

    // ---- Phase 3 selection queries ----
    if (text.startsWith('SELECT * FROM social_post_publications WHERE platform IN (') && text.includes("status = 'FAILED' AND error_code IN")) {
      const listed = [...text.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).filter((v) => !v.startsWith('ATTEMPT') && v !== 'FAILED');
      return [db.pubs.filter((p) => listed.includes(p.platform) && p.account_id && p.status === 'FAILED' && ['ATTEMPT_INTERRUPTED', 'ATTEMPT_AMBIGUOUS'].includes(p.error_code))
        .slice(0, params[0]).map((r) => ({ ...r }))];
    }
    const postDue = (p, strictLt) => String(p.status).toUpperCase() === 'SCHEDULED' && p.approval_status === 'APPROVED' && !p.cancelled_at
      && p.scheduled_at_utc && p.target_accounts_json && (strictLt ? true : true);
    if (text.startsWith("SELECT id FROM social_posts WHERE UPPER(status) = 'SCHEDULED'")) {
      const [cutoff, limit] = params;
      return [db.posts.filter((p) => postDue(p) && toMs(p.scheduled_at_utc) < toMs(cutoff) && !db.pubs.some((x) => x.post_id === p.id && x.status !== 'PENDING'))
        .slice(0, limit).map((p) => ({ id: p.id }))];
    }
    if (text.startsWith("SELECT id, user_id FROM social_posts WHERE UPPER(status) = 'SCHEDULED'")) {
      const [now, cutoff, limit] = params;
      return [db.posts.filter((p) => postDue(p) && toMs(p.scheduled_at_utc) <= toMs(now) && toMs(p.scheduled_at_utc) >= toMs(cutoff))
        .sort((a, b) => toMs(a.scheduled_at_utc) - toMs(b.scheduled_at_utc)).slice(0, limit).map((p) => ({ id: p.id, user_id: p.user_id }))];
    }
    if (text.startsWith('SELECT DISTINCT post_id AS id, user_id FROM social_post_publications')) {
      const [now, max, nowC, nowD, limit] = params;
      const seen = new Map();
      for (const r of db.pubs) {
        if (!r.account_id) continue;
        const hit = (r.status === 'FAILED' && r.retryable === 1 && r.next_retry_at && toMs(r.next_retry_at) <= toMs(now) && r.attempt_count < max)
          || (r.status === 'PROCESSING' && (!r.claimed_until || toMs(r.claimed_until) < toMs(nowC)))
          || (r.status === 'PUBLISHING' && toMs(r.claimed_until) < toMs(nowD));
        if (hit && !seen.has(r.post_id)) seen.set(r.post_id, { id: r.post_id, user_id: r.user_id });
      }
      return [[...seen.values()].slice(0, limit)];
    }
    if (text.startsWith("UPDATE social_posts SET status = 'FAILED', publish_error = ? WHERE id = ? AND UPPER(status) = 'SCHEDULED'")) {
      const post = db.posts.find((p) => p.id === params[1] && String(p.status).toUpperCase() === 'SCHEDULED');
      if (post) Object.assign(post, { status: 'FAILED', publish_error: params[0] });
      return [{ affectedRows: post ? 1 : 0 }];
    }
    if (text.startsWith('UPDATE social_posts SET target_accounts_json = ? WHERE id = ?')) {
      const post = db.posts.find((p) => p.id === params[1] && (p.user_id === params[2] || p.assigned_creator_id === params[3]));
      if (post) post.target_accounts_json = params[0];
      return [{ affectedRows: post ? 1 : 0 }];
    }

    if (text.startsWith("UPDATE social_posts SET status = 'SCHEDULED'")) {
      const post = db.posts.find((p) => p.id === params[0] && ['FAILED', 'PARTIAL', 'PUBLISHING'].includes(p.status));
      if (post) { post.status = 'SCHEDULED'; if (text.includes('publish_error = NULL')) post.publish_error = null; }
      return [{ affectedRows: post ? 1 : 0 }];
    }
    if (text.startsWith("SELECT id FROM social_posts WHERE UPPER(status) IN")) {
      return [db.posts.filter((p) => ['SCHEDULED', 'PUBLISHING', 'PARTIAL'].includes(String(p.status).toUpperCase()) && p.approval_status === 'APPROVED' && !p.cancelled_at && p.target_accounts_json).map((p) => ({ id: p.id }))];
    }

    // ---- scheduler locks ----
    if (text.startsWith('INSERT IGNORE INTO social_scheduler_locks')) {
      const [name, by, until] = params;
      if (!db.locks[name]) db.locks[name] = { locked_by: by, locked_until: until };
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('UPDATE social_scheduler_locks SET locked_by = ?')) {
      const [by, until, name, nowStr, by2] = params;
      const l = db.locks[name];
      if (l && (l.locked_until <= nowStr || l.locked_by === by2)) { Object.assign(l, { locked_by: by, locked_until: until }); return [{ affectedRows: 1 }]; }
      return [{ affectedRows: 0 }];
    }
    if (text.startsWith('UPDATE social_scheduler_locks SET locked_until = ?')) {
      const [until, , summary, name, by] = params;
      const l = db.locks[name];
      if (l && l.locked_by === by) { l.locked_until = until; l.last_result_json = summary; return [{ affectedRows: 1 }]; }
      return [{ affectedRows: 0 }];
    }

    let m = /^UPDATE social_post_publications SET (.+) WHERE id = \? AND user_id = \?(.*)$/.exec(text);
    if (m) {
      const cols = m[1].split(',').map((c) => c.trim().replace(/ = \?$/, ''));
      const extraWhere = m[2].trim();
      const idVal = params[cols.length];
      const uidVal = params[cols.length + 1];
      const restParams = params.slice(cols.length + 2);
      const row = db.pubs.find((p) => {
        if (p.id !== idVal || p.user_id !== uidVal) return false;
        if (extraWhere.includes("status = 'PUBLISHING' AND claimed_until = ?")) {
          return p.status === 'PUBLISHING' && toMs(p.claimed_until) === toMs(restParams[0]);
        }
        if (extraWhere.includes('AND status IN (')) {
          return restParams.includes(p.status);
        }
        return true;
      });
      if (row) cols.forEach((c, i) => { row[c] = params[i]; });
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (text.startsWith("UPDATE social_accounts SET status = 'NEEDS_REAUTH'")) {
      const acc = db.accounts.find((a) => a.id === params[1] && a.user_id === params[2]);
      if (acc) Object.assign(acc, { status: 'NEEDS_REAUTH', publish_ready: 0, last_error: params[0] });
      return [{ affectedRows: acc ? 1 : 0 }];
    }
    m = /^UPDATE social_posts SET (.+) WHERE id = \?$/.exec(text);
    if (m) {
      const cols = m[1].split(',').map((c) => c.trim().replace(/ = \?$/, ''));
      const post = db.posts.find((p) => p.id === params[cols.length]);
      if (post) cols.forEach((c, i) => { post[c] = params[i]; });
      return [{ affectedRows: post ? 1 : 0 }];
    }
    throw new Error(`FakeDb: unhandled SQL: ${text.slice(0, 140)}`);
  };
  return db;
}
