import crypto from 'crypto';
import os from 'os';
import { getPool } from '../../db/pool.js';
import { refreshDueInstagramTokens } from './metaAccountService.js';
import { runAutoPublishPass } from './socialAutoPublisher.js';
import { isTokenKeyConfigured } from './tokenCrypto.js';
import { isAutoPublishEnabled, getPublishingSchemaCapability } from './socialPublisherService.js';

const INSTANCE_ID = `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
const LOCK_NAME = 'social_reminder_worker';
const IG_REFRESH_LOCK_NAME = 'social_instagram_token_refresh';
const AUTO_PUBLISH_LOCK_NAME = 'social_auto_publisher';
let autoPublishTimer = null;
let autoPublishStartup = null;
let isAutoPublishRunning = false;

let schedulerTimer = null;
let startupTimeout = null;
let isTickRunning = false;
let igRefreshTimer = null;
let igRefreshStartup = null;
let isIgRefreshRunning = false;

/**
 * Validate an IANA timezone string, falling back to 'UTC'.
 */
export function normalizeTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return 'UTC';
  const trimmed = tz.trim();
  if (!trimmed) return 'UTC';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return 'UTC';
  }
}

/**
 * Extract date/time parts in an IANA timezone using Intl.DateTimeFormat.
 */
function getZonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = fmt.formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(hour),
    minute: Number(map.minute),
    second: Number(map.second)
  };
}

/**
 * Convert a local date (YYYY-MM-DD) and time (HH:mm) in an IANA timezone
 * into an exact UTC Date (2-pass resolution handles DST transitions accurately).
 */
export function toUtcDate(dateStr, timeStr = '09:00', timeZone = 'UTC') {
  const safeTz = normalizeTimeZone(timeZone);
  const cleanDate = String(dateStr || '').slice(0, 10);
  const cleanTime = String(timeStr || '09:00').slice(0, 5);

  const [y, m, d] = cleanDate.split('-').map(Number);
  const [hh, mm] = cleanTime.split(':').map(Number);
  if (!y || !m || !d) return null;

  const targetAsUtcMs = Date.UTC(y, m - 1, d, Number.isFinite(hh) ? hh : 9, Number.isFinite(mm) ? mm : 0, 0);
  if (safeTz === 'UTC') {
    return new Date(targetAsUtcMs);
  }

  // Pass 1: estimate offset at targetAsUtcMs
  const p1 = getZonedParts(new Date(targetAsUtcMs), safeTz);
  const p1AsUtcMs = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second);
  const guess1Ms = targetAsUtcMs - (p1AsUtcMs - targetAsUtcMs);

  // Pass 2: refine offset at guess1Ms for DST boundary accuracy
  const p2 = getZonedParts(new Date(guess1Ms), safeTz);
  const p2AsUtcMs = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second);
  const finalMs = guess1Ms + (targetAsUtcMs - p2AsUtcMs);
  return new Date(finalMs);
}

/**
 * Format a JS Date as MySQL UTC DATETIME ('YYYY-MM-DD HH:MM:SS').
 */
export function formatUtcForMySQL(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/**
 * Parse a MySQL DATETIME string or Date object as UTC Date.
 */
export function parseMySqlUtcDate(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  const s = String(val).trim();
  if (!s) return null;
  if (s.endsWith('Z') || s.includes('T')) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(`${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Format a UTC Date into { dateStr, timeStr } in a target IANA timezone.
 */
export function formatDateInTimeZone(utcDate, timeZone = 'UTC') {
  const safeTz = normalizeTimeZone(timeZone);
  const d = utcDate instanceof Date ? utcDate : parseMySqlUtcDate(utcDate);
  if (!d) return { dateStr: '', timeStr: '09:00' };
  const p = getZonedParts(d, safeTz);
  const dateStr = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  const timeStr = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  return { dateStr, timeStr };
}

export async function acquireSchedulerLock(pool, ttlSeconds = 55, lockName = LOCK_NAME, instanceId = INSTANCE_ID, nowMs = Date.now()) {
  const nowStr = formatUtcForMySQL(new Date(nowMs));
  const untilStr = formatUtcForMySQL(new Date(nowMs + ttlSeconds * 1000));

  await pool.query(
    `INSERT IGNORE INTO social_scheduler_locks (lock_name, locked_by, locked_until)
     VALUES (?, ?, ?)`,
    [lockName, instanceId, untilStr]
  );

  const [res] = await pool.query(
    `UPDATE social_scheduler_locks
     SET locked_by = ?, locked_until = ?
     WHERE lock_name = ? AND (locked_until <= ? OR locked_by = ?)`,
    [instanceId, untilStr, lockName, nowStr, instanceId]
  );

  return res.affectedRows > 0;
}

export async function releaseSchedulerLock(pool, resultSummary, lockName = LOCK_NAME, instanceId = INSTANCE_ID, nowMs = Date.now()) {
  const nowStr = formatUtcForMySQL(new Date(nowMs));
  await pool.query(
    `UPDATE social_scheduler_locks
     SET locked_until = ?, last_run_at = ?, last_result_json = ?
     WHERE lock_name = ? AND locked_by = ?`,
    [nowStr, nowStr, JSON.stringify(resultSummary), lockName, instanceId]
  );
}

/**
 * Idempotently record a reminder in social_reminders and create a corresponding
 * in-app notification in social_notifications (only once per unique key).
 */
/**
 * Posts that the automatic publisher will handle (auto-publishing on, approved, stored targets). Reminders for these must not
 * tell the user to publish manually. Empty before the publishing migration exists or when auto-publishing is off.
 */
export async function loadAutoManagedPostIds(pool) {
  if (!isAutoPublishEnabled()) return new Set();
  try {
    const cap = await getPublishingSchemaCapability(pool);
    if (!cap.publications || !cap.postColumns) return new Set();
    const [rows] = await pool.query(
      `SELECT id FROM social_posts WHERE UPPER(status) IN ('SCHEDULED','PUBLISHING','PARTIAL') AND approval_status = 'APPROVED'
       AND cancelled_at IS NULL AND target_accounts_json IS NOT NULL`
    );
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set();
  }
}

/** Reminder wording. `auto` = the post is published automatically, so no manual-publishing instructions. */
export function reminderCopy(kind, { auto, title, dateStr, timeStr, tz }) {
  const when = `${dateStr} ${timeStr} ${tz}`;
  if (auto) {
    if (kind === 'REMINDER_24H') return { title: '24-Hour Post Reminder', message: `"${title}" is scheduled for ${dateStr} at ${timeStr} (${tz}) and will be published automatically to its selected accounts.` };
    if (kind === 'DUE_TIME') return { title: 'Post Publishing Automatically', message: `"${title}" has reached its scheduled time (${when}) and is being published automatically. Check its status in the Social Scheduler.` };
    if (kind === 'OVERDUE') return { title: 'Scheduled Post Needs Attention', message: `"${title}" is past its scheduled time (${when}) and is not published yet. Automatic publishing may be retrying; open the post to see each account's status or retry.` };
  }
  if (kind === 'REMINDER_24H') return { title: '24-Hour Post Reminder', message: `"${title}" is scheduled for ${dateStr} at ${timeStr} (${tz}). Prepare for manual publishing.` };
  if (kind === 'DUE_TIME') return { title: 'Post Due for Manual Publishing', message: `"${title}" has reached its scheduled time (${when}). Please publish manually on your linked channel.` };
  return { title: 'Overdue Scheduled Post', message: `"${title}" is past its scheduled time (${when}) and still awaiting manual publishing.` };
}

export async function tryInsertReminderAndNotify(pool, {
  postId,
  userId,
  reminderType,
  scheduledForUtcStr,
  notifType,
  title,
  message
}) {
  const reminderId = 'srem_' + crypto.randomBytes(5).toString('hex');
  const [remRes] = await pool.query(
    `INSERT IGNORE INTO social_reminders
     (id, post_id, user_id, reminder_type, scheduled_for_utc, status, message, sent_at)
     VALUES (?, ?, ?, ?, ?, 'SENT', ?, CURRENT_TIMESTAMP)`,
    [reminderId, postId, userId, reminderType, scheduledForUtcStr, message]
  );

  if (remRes.affectedRows === 0) {
    return false; // Already processed for this post + reminder_type + scheduled_for_utc
  }

  const notifId = 'snotif_' + crypto.randomBytes(5).toString('hex');
  try {
    await pool.query(
      `INSERT INTO social_notifications
       (id, user_id, type, title, message, post_id, actor_id, is_read)
       VALUES (?, ?, ?, ?, ?, ?, 'system_scheduler', 0)`,
      [notifId, userId, notifType, title, message, postId]
    );
    await pool.query(
      'UPDATE social_reminders SET notification_id = ? WHERE id = ?',
      [notifId, reminderId]
    );
  } catch (err) {
    // The reminder row is the dedupe key. If the notification could not be written, remove the row (and any half-written
    // notification) so the NEXT tick retries; otherwise the reminder would be silently lost forever.
    await pool.query('DELETE FROM social_notifications WHERE id = ?', [notifId]).catch(() => {});
    await pool.query('DELETE FROM social_reminders WHERE id = ?', [reminderId]).catch(() => {});
    throw err;
  }

  return true;
}

/**
 * Execute one monitoring pass over scheduled and approval-pending posts.
 * Accepts optional nowUtc for deterministic testing.
 */
export async function runSchedulerTick({ nowUtc = new Date(), bypassLock = false } = {}) {
  if (isTickRunning) {
    return { skipped: true, reason: 'previous_tick_running' };
  }
  isTickRunning = true;
  const pool = getPool();
  let lockAcquired = false;

  const summary = {
    ranAtUtc: nowUtc.toISOString(),
    instanceId: INSTANCE_ID,
    processedPosts: 0,
    remindersCreated: 0,
    byType: {
      REMINDER_24H: 0,
      REMINDER_1H: 0,
      DUE_TIME: 0,
      OVERDUE: 0,
      PENDING_APPROVAL: 0
    }
  };

  try {
    if (!bypassLock) {
      lockAcquired = await acquireSchedulerLock(pool, 55);
      if (!lockAcquired) {
        return { skipped: true, reason: 'locked_by_another_instance' };
      }
    }

    const [settingsRows] = await pool.query('SELECT * FROM social_user_settings');
    const settingsByUser = new Map(settingsRows.map((s) => [s.user_id, s]));

    // 1. Monitor SCHEDULED, non-cancelled posts (never auto-publishes)
    const [schedPosts] = await pool.query(
      `SELECT id, user_id, assigned_creator_id, title, platform, scheduled_date, scheduled_time, scheduled_at_utc, timezone
       FROM social_posts
       WHERE UPPER(status) = 'SCHEDULED'
         AND cancelled_at IS NULL
         AND scheduled_at_utc IS NOT NULL`
    );

    const autoManaged = await loadAutoManagedPostIds(pool);
    const nowMs = nowUtc.getTime();
    const ONE_HOUR_MS = 60 * 60 * 1000;
    const TWENTY_FOUR_HOURS_MS = 24 * ONE_HOUR_MS;
    const FIFTEEN_MIN_MS = 15 * 60 * 1000;

    for (const post of schedPosts) {
      summary.processedPosts += 1;
      const schedUtc = parseMySqlUtcDate(post.scheduled_at_utc);
      if (!schedUtc) continue;

      const scheduledForUtcStr = formatUtcForMySQL(schedUtc);
      const diffMs = schedUtc.getTime() - nowMs;
      const recipientId = post.assigned_creator_id || post.user_id;
      const userCfg = settingsByUser.get(recipientId);
      const userTz = normalizeTimeZone(userCfg?.timezone || post.timezone || 'UTC');
      const localDisplay = formatDateInTimeZone(schedUtc, userTz);

      const en24 = userCfg ? Boolean(userCfg.reminder_24h_enabled) : true;
      const en1h = userCfg ? Boolean(userCfg.reminder_1h_enabled) : true;
      const enDue = userCfg ? Boolean(userCfg.reminder_due_enabled) : true;
      const enOver = userCfg ? Boolean(userCfg.reminder_overdue_enabled) : true;

      if (en24 && diffMs > ONE_HOUR_MS && diffMs <= TWENTY_FOUR_HOURS_MS) {
        const created = await tryInsertReminderAndNotify(pool, {
          postId: post.id,
          userId: recipientId,
          reminderType: 'REMINDER_24H',
          scheduledForUtcStr,
          notifType: 'SCHEDULE_REMINDER_24H',
          ...reminderCopy('REMINDER_24H', { auto: autoManaged.has(post.id), title: post.title, dateStr: localDisplay.dateStr, timeStr: localDisplay.timeStr, tz: userTz })
        });
        if (created) {
          summary.remindersCreated += 1;
          summary.byType.REMINDER_24H += 1;
        }
      } else if (en1h && diffMs > 0 && diffMs <= ONE_HOUR_MS) {
        const created = await tryInsertReminderAndNotify(pool, {
          postId: post.id,
          userId: recipientId,
          reminderType: 'REMINDER_1H',
          scheduledForUtcStr,
          notifType: 'SCHEDULE_REMINDER_1H',
          title: '1-Hour Post Reminder',
          message: `"${post.title}" is due in under 1 hour (${localDisplay.dateStr} ${localDisplay.timeStr} ${userTz}).`
        });
        if (created) {
          summary.remindersCreated += 1;
          summary.byType.REMINDER_1H += 1;
        }
      } else if (enDue && diffMs <= 0 && diffMs >= -FIFTEEN_MIN_MS) {
        const created = await tryInsertReminderAndNotify(pool, {
          postId: post.id,
          userId: recipientId,
          reminderType: 'DUE_TIME',
          scheduledForUtcStr,
          notifType: 'SCHEDULE_DUE_MANUAL',
          ...reminderCopy('DUE_TIME', { auto: autoManaged.has(post.id), title: post.title, dateStr: localDisplay.dateStr, timeStr: localDisplay.timeStr, tz: userTz })
        });
        if (created) {
          summary.remindersCreated += 1;
          summary.byType.DUE_TIME += 1;
        }
      } else if (enOver && diffMs < -FIFTEEN_MIN_MS) {
        const created = await tryInsertReminderAndNotify(pool, {
          postId: post.id,
          userId: recipientId,
          reminderType: 'OVERDUE',
          scheduledForUtcStr,
          notifType: 'SCHEDULE_OVERDUE',
          ...reminderCopy('OVERDUE', { auto: autoManaged.has(post.id), title: post.title, dateStr: localDisplay.dateStr, timeStr: localDisplay.timeStr, tz: userTz })
        });
        if (created) {
          summary.remindersCreated += 1;
          summary.byType.OVERDUE += 1;
        }
      }
    }

    // 2. Monitor PENDING_APPROVAL posts with assigned reviewer
    const [pendingPosts] = await pool.query(
      `SELECT id, title, assigned_reviewer_id, scheduled_at_utc, submitted_at, created_at
       FROM social_posts
       WHERE approval_status = 'PENDING_APPROVAL'
         AND assigned_reviewer_id IS NOT NULL
         AND cancelled_at IS NULL
         AND UPPER(status) != 'CANCELLED'`
    );

    const TWELVE_HOURS_MS = 12 * ONE_HOUR_MS;
    for (const post of pendingPosts) {
      const schedUtc = parseMySqlUtcDate(post.scheduled_at_utc);
      const submittedAt = parseMySqlUtcDate(post.submitted_at || post.created_at);
      const isUrgentSchedule = schedUtc && schedUtc.getTime() - nowMs <= TWENTY_FOUR_HOURS_MS;
      const isStaleSubmission = submittedAt && nowMs - submittedAt.getTime() >= TWELVE_HOURS_MS;

      if (isUrgentSchedule || isStaleSubmission) {
        const refUtcStr = formatUtcForMySQL(schedUtc || submittedAt || nowUtc);
        const created = await tryInsertReminderAndNotify(pool, {
          postId: post.id,
          userId: post.assigned_reviewer_id,
          reminderType: 'PENDING_APPROVAL',
          scheduledForUtcStr: refUtcStr,
          notifType: 'APPROVAL_REMINDER',
          title: 'Pending Approval Reminder',
          message: `"${post.title}" is awaiting your approval decision.`
        });
        if (created) {
          summary.remindersCreated += 1;
          summary.byType.PENDING_APPROVAL += 1;
        }
      }
    }

    if (lockAcquired) {
      await releaseSchedulerLock(pool, summary);
    }
    return summary;
  } catch (err) {
    console.error('[SocialScheduler] Tick error:', err.message);
    if (lockAcquired) {
      try {
        await releaseSchedulerLock(pool, { error: err.message, ranAtUtc: nowUtc.toISOString() });
      } catch {}
    }
    throw err;
  } finally {
    isTickRunning = false;
  }
}

/**
 * Refresh Instagram long-lived tokens nearing expiry. Fully separate from reminders
 * (and from future publishing): own lock, own timer, never touches posts.
 */
export async function runInstagramTokenRefreshTick({ now = new Date(), bypassLock = false } = {}) {
  if (isIgRefreshRunning) return { skipped: true, reason: 'previous_tick_running' };
  isIgRefreshRunning = true;
  const pool = getPool();
  let locked = false;
  try {
    if (!bypassLock) {
      locked = await acquireSchedulerLock(pool, 300, IG_REFRESH_LOCK_NAME);
      if (!locked) return { skipped: true, reason: 'locked_by_another_instance' };
    }
    const summary = await refreshDueInstagramTokens({ pool, now });
    if (locked) await releaseSchedulerLock(pool, summary, IG_REFRESH_LOCK_NAME);
    return summary;
  } catch (err) {
    console.error('[SocialScheduler] Instagram token refresh tick error:', err.code || err.message);
    if (locked) {
      try { await releaseSchedulerLock(pool, { error: 'tick_failed' }, IG_REFRESH_LOCK_NAME); } catch {}
    }
    return { error: true };
  } finally {
    isIgRefreshRunning = false;
  }
}

/**
 * Automatic publishing tick (Phase 3). Own DB lock, so only one instance scans at a time; the per-publication atomic
 * claim in publishPost is the second, independent guard against duplicates. Opt-in via SOCIAL_AUTO_PUBLISH_ENABLED=true.
 */
export async function runAutoPublishTick({ now = new Date(), pool = getPool(), instanceId = INSTANCE_ID, pass = runAutoPublishPass, deps = {}, force = false } = {}) {
  if (!force && !isAutoPublishEnabled()) return { skipped: true, reason: 'disabled' };
  if (isAutoPublishRunning) return { skipped: true, reason: 'previous_tick_running' };
  isAutoPublishRunning = true;
  let locked = false;
  try {
    locked = await acquireSchedulerLock(pool, 150, AUTO_PUBLISH_LOCK_NAME, instanceId, now.getTime());
    if (!locked) return { skipped: true, reason: 'locked_by_another_instance' };
    const summary = await pass({ pool, now, deps });
    await releaseSchedulerLock(pool, { ...summary, ranAtUtc: now.toISOString() }, AUTO_PUBLISH_LOCK_NAME, instanceId, now.getTime());
    return summary;
  } catch (err) {
    console.error('[SocialScheduler] Auto-publish tick error:', err?.code || 'tick_failed');
    if (locked) {
      try { await releaseSchedulerLock(pool, { error: 'tick_failed' }, AUTO_PUBLISH_LOCK_NAME, instanceId, now.getTime()); } catch {}
    }
    return { error: true };
  } finally {
    isAutoPublishRunning = false;
  }
}

/**
 * Start the background Node.js scheduler on server boot.
 */
export function startSocialScheduler() {
  if (schedulerTimer || startupTimeout) return;
  const intervalMs = Math.max(10000, Number(process.env.SOCIAL_SCHEDULER_INTERVAL_MS || 60000));

  if (!isTokenKeyConfigured()) {
    console.warn('[SocialScheduler] SOCIAL_TOKEN_ENCRYPTION_KEY is not configured (min 32 chars): connecting accounts and publishing are disabled until it is set.');
  }
  console.log(`[SocialScheduler] Starting background reminder worker (interval=${intervalMs}ms, instance=${INSTANCE_ID})`);
  startupTimeout = setTimeout(() => {
    runSchedulerTick().catch((err) => console.error('[SocialScheduler] Initial tick failed:', err.message));
  }, 4000);

  schedulerTimer = setInterval(() => {
    runSchedulerTick().catch((err) => console.error('[SocialScheduler] Interval tick failed:', err.message));
  }, intervalMs);

  // Instagram token refresh (default every 6h; separate from reminders)
  const igIntervalMs = Math.max(60000, Number(process.env.SOCIAL_IG_REFRESH_INTERVAL_MS || 6 * 60 * 60 * 1000));
  igRefreshStartup = setTimeout(() => { runInstagramTokenRefreshTick(); }, 30000);
  igRefreshTimer = setInterval(() => { runInstagramTokenRefreshTick(); }, igIntervalMs);

  // Automatic publishing: OFF unless SOCIAL_AUTO_PUBLISH_ENABLED=true
  if (isAutoPublishEnabled()) {
    const pubMs = Math.max(15000, Number(process.env.SOCIAL_AUTO_PUBLISH_INTERVAL_MS || 30000));
    console.log(`[SocialScheduler] Auto-publishing ENABLED (interval=${pubMs}ms)`);
    autoPublishStartup = setTimeout(() => { runAutoPublishTick(); }, 8000);
    autoPublishTimer = setInterval(() => { runAutoPublishTick(); }, pubMs);
  } else {
    console.log('[SocialScheduler] Auto-publishing is disabled (set SOCIAL_AUTO_PUBLISH_ENABLED=true to enable).');
  }
}

/**
 * Gracefully stop the background scheduler on server shutdown.
 */
export function stopSocialScheduler() {
  if (autoPublishStartup) { clearTimeout(autoPublishStartup); autoPublishStartup = null; }
  if (autoPublishTimer) { clearInterval(autoPublishTimer); autoPublishTimer = null; }
  if (igRefreshStartup) { clearTimeout(igRefreshStartup); igRefreshStartup = null; }
  if (igRefreshTimer) { clearInterval(igRefreshTimer); igRefreshTimer = null; }
  if (startupTimeout) {
    clearTimeout(startupTimeout);
    startupTimeout = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  console.log('[SocialScheduler] Stopped background reminder worker.');
}
