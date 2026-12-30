const express = require('express');
const router = express.Router();
const { getDB } = require('../models/database');

// 归一化“预约到期时间”为本地 YYYY-MM-DD HH:MM:SS（与 sqlite datetime('now','localtime') 同格式，可直接字符串比较）
function normalizeToLocalDT(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  let s = v.trim().replace('T', ' ').replace('Z', '');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [Y, Mo, D, H, Mi, Se] = [+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0)];
  const d = new Date(Y, Mo - 1, D, H, Mi, Se);
  if (isNaN(d.getTime())) return null;
  // 拒绝 2026-02-30 这类会被 Date 自动进位的不合法日期
  if (d.getFullYear() !== Y || d.getMonth() !== Mo - 1 || d.getDate() !== D || d.getHours() !== H || d.getMinutes() !== Mi) return null;
  const p = n => String(n).padStart(2, '0');
  return `${Y}-${p(Mo)}-${p(D)} ${p(H)}:${p(Mi)}:${p(Se)}`;
}

function nowLocal(db) {
  return db.prepare("SELECT datetime('now','localtime') AS t").get().t;
}

// 释放/完成单条预约：置为 completed + ended_at；若有排队团队自动接替(激活)，否则若无其他活跃预约则平台回 idle，并记日志。
// 手动释放与定时自动释放共用此逻辑，保证行为一致。
function completeReservation(db, reservation, logDetail, releaseReason) {
  if (releaseReason) {
    db.prepare("UPDATE reservations SET status='completed', ended_at=datetime('now','localtime'), updated_at=datetime('now','localtime'), release_reason=? WHERE id=?")
      .run(releaseReason, reservation.id);
  } else {
    db.prepare("UPDATE reservations SET status='completed', ended_at=datetime('now','localtime'), updated_at=datetime('now','localtime') WHERE id=?")
      .run(reservation.id);
  }

  // 排队接替：该平台若有排队(队列表有行)，自动为该团队建一条 active 预约并接替使用，平台保持/转为 in_use。
  const queued = db.prepare("SELECT * FROM reservation_queue WHERE platform_id=? LIMIT 1").get(reservation.platform_id);
  if (queued) {
    const promoteEnd = (queued.duration_hours != null && queued.duration_hours > 0)
      ? db.prepare("SELECT datetime('now','localtime', ?) AS t").get(`+${queued.duration_hours} hours`).t
      : null;
    db.prepare(`INSERT INTO reservations (team_id, platform_id, stage_id, purpose, owner, status, reserve_end_at)
                VALUES (?,?,?,?,?,'active',?)`)
      .run(queued.team_id, queued.platform_id, queued.stage_id || reservation.stage_id, queued.purpose || '', queued.owner || '', promoteEnd);
    db.prepare("DELETE FROM reservation_queue WHERE id=?").run(queued.id);
    db.prepare("UPDATE platforms SET status='in_use', updated_at=datetime('now','localtime') WHERE id=?").run(reservation.platform_id);
    db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?,'queue_promote',?,'排队团队自动接替')")
      .run(reservation.platform_id, queued.team_id);
  } else {
    const otherActive = db.prepare("SELECT COUNT(*) AS c FROM reservations WHERE platform_id=? AND status='active'").get(reservation.platform_id);
    if (otherActive.c === 0) {
      db.prepare("UPDATE platforms SET status='idle', updated_at=datetime('now','localtime') WHERE id=?").run(reservation.platform_id);
    }
  }
  db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?,'release',?,?)")
    .run(reservation.platform_id, reservation.team_id, logDetail || 'Released');
}

// —— 自动释放扫描：查找已到期仍在活跃状态的按小时预约，逐条完成释放 ——
function sweepExpiredReservations() {
  const db = getDB();
  const now = nowLocal(db);
  const expired = db.prepare(
    "SELECT * FROM reservations WHERE status='active' AND reserve_end_at IS NOT NULL AND reserve_end_at <> '' AND reserve_end_at <= ?"
  ).all(now);
  for (const r of expired) {
    completeReservation(db, r, `AutoReleased 到期自动释放 @${r.reserve_end_at}`);
    console.log(`[auto-release] reservation #${r.id} (${r.platform_id}/${r.team_id}) auto-released`);
  }
  return expired.length;
}

// 获取当前阶段的分配概览 (作为主看板数据)
router.get('/overview', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDB();
  const currentStage = db.prepare("SELECT value FROM system_config WHERE key='current_stage'").get()?.value || 'BU';

  const stages = db.prepare('SELECT * FROM stages ORDER BY sort_order').all();
  const platforms = db.prepare('SELECT * FROM platforms ORDER BY id').all();
  const teams = db.prepare('SELECT * FROM teams ORDER BY display_name').all();
  const allocations = db.prepare(`
    SELECT sa.*, t.display_name as team_name, t.color as team_color, t.owners
    FROM stage_allocations sa
    JOIN teams t ON t.id = sa.team_id
    WHERE sa.stage_id=?
    ORDER BY sa.priority, t.display_name
  `).all(currentStage);
  const activeReservations = db.prepare(`
    SELECT r.*, t.display_name as team_name, p.label as platform_label
    FROM reservations r
    JOIN teams t ON t.id = r.team_id
    JOIN platforms p ON p.id = r.platform_id
    WHERE r.status='active'
  `).all();
  const queuedReservations = db.prepare(`
    SELECT q.*, t.display_name as team_name, p.label as platform_label
    FROM reservation_queue q
    JOIN teams t ON t.id = q.team_id
    JOIN platforms p ON p.id = q.platform_id
    ORDER BY q.created_at
  `).all();

  res.json({
    currentStage,
    stages,
    platforms,
    teams,
    allocations,
    activeReservations,
    queuedReservations
  });
});

// 创建预约 (团队使用平台)
router.post('/reserve', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { teamId, platformId, purpose, owner, stageId, isAdmin, isOwner, reserveEndAt } = req.body;
  if (!teamId || !platformId) return res.status(400).json({ error: 'teamId and platformId required' });

  const db = getDB();
  const team = db.prepare('SELECT * FROM teams WHERE id=?').get(teamId);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(platformId);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  const currentStage = stageId || db.prepare("SELECT value FROM system_config WHERE key='current_stage'").get()?.value || 'BU';

  // 2026-09-28: 必须有团队信息才能预约 —— 平台在当前阶段至少预分配给一个团队(day_allocations 有记录)，
  // 否则拒绝。目的是防止产生"使用中但无团队信息"的脏状态(如此前 BU5 残留 in_use 却没有任何活跃预约)。
  // domain owner 暂时豁免(用户明确要求"domain owner 暂时不需要受预分配限制", 2026-09-28)：
  // admin 仍需团队信息，owner 跳过平台级与团队级两张预分配校验。
  // 2026-10-01: 空闲(idle)平台随时可预约 —— 空闲=无活跃预约(真正空闲), 预约本身即建立团队信息,
  // 不会产生"使用中但无团队信息"脏状态; 非空闲平台仍须预分配。
  // 2026-10-02: 共享平台也可预约 —— 平台已有活跃预约(active reservations, 正被其他团队共享使用)
  // 即视为"有团队信息", 无需 day_allocations(预分配已清空)。业务规则: 一台 BU 允许 2~3 团队共享,
  // 被占用不是不可预约的理由。仍保留对"in_use 但既无活跃预约也无预分配"脏状态的拦截。
  if (!isOwner) {
    const platAlloc = db.prepare('SELECT COUNT(*) AS c FROM day_allocations WHERE platform_id=? AND stage_id=?').get(platformId, currentStage);
    const isFreeIdle = platform.status === 'idle';
    const hasActiveRes = db.prepare("SELECT COUNT(*) AS c FROM reservations WHERE platform_id=? AND status='active'").get(platformId).c > 0;
    if ((!platAlloc || platAlloc.c === 0) && !isFreeIdle && !hasActiveRes) {
      return res.status(400).json({ error: '该平台没有团队信息，无法预约。请先在团队分配中为该平台预分配团队后再预约' });
    }
  }

  // 非 admin：只能预约自己的团队已预分配的平台(owner 已被豁免, 此分支仅兜底); 空闲平台同样放行(2026-10-01)
  if (!isAdmin && !isOwner) {
    const alloc = db.prepare('SELECT COUNT(*) as c FROM day_allocations WHERE platform_id=? AND team_id=? AND stage_id=?').get(platformId, teamId, currentStage);
    if ((!alloc || alloc.c === 0) && platform.status !== 'idle') {
      return res.status(403).json({ error: '该平台未预分配给您的团队，请联系管理员预约' });
    }
  }

  // 按小时预约：到期自动释放（reserveEndAt = 期望的自动释放时间）
  // 预约方式约定: 传了 reserveEndAt = 按小时(最长24小时, 到期自动释放, 到期后需重新预约);
  //              未传 reserveEndAt = 长期预约(不自动释放, 必须填写理由)。
  let reserveEnd = null;
  if (reserveEndAt !== undefined && reserveEndAt !== null && reserveEndAt !== '') {
    reserveEnd = normalizeToLocalDT(reserveEndAt);
    if (!reserveEnd) return res.status(400).json({ error: '预约到期时间格式不正确 (应如 2026-10-14 18:00:00)' });
    const now = nowLocal(db);
    if (reserveEnd <= now) return res.status(400).json({ error: '预约到期时间必须晚于当前时间' });
    const diffMs = new Date(reserveEnd) - new Date(now);
    if (diffMs > 24 * 3600 * 1000) return res.status(400).json({ error: '按小时预约最长 24 小时，如需长期使用请选择长期预约' });
  } else if (!(purpose && String(purpose).trim())) {
    // 长期预约(无到期时间)必须填写理由
    return res.status(400).json({ error: '长期预约必须填写理由' });
  }

  db.prepare(`
    INSERT INTO reservations (team_id, platform_id, stage_id, purpose, owner, status, reserve_end_at)
    VALUES (?,?,?,?,?,'active',?)
  `).run(teamId, platformId, currentStage, purpose || '', owner || team.owners.split(',')[0], reserveEnd);

  // 更新平台状态
  db.prepare("UPDATE platforms SET status='in_use', updated_at=datetime('now','localtime') WHERE id=?").run(platformId);
  db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?,'reserve',?,?)").run(platformId, teamId, purpose || 'Reserved');

  res.json({ success: true, message: `${team.display_name} reserved ${platformId}` });
});

// 释放平台
router.post('/release', (req, res) => {
  const { reservationId, isAdmin, teamId } = req.body;
  if (!reservationId) return res.status(400).json({ error: 'reservationId required' });

  const db = getDB();
  const reservation = db.prepare('SELECT * FROM reservations WHERE id=?').get(reservationId);
  if (!reservation) return res.status(404).json({ error: 'Reservation not found' });

  // 非 admin(owner)：只能释放本团队(team_id)的预约，防止跨团队释放
  if (!isAdmin && (teamId || '') !== reservation.team_id) {
    return res.status(403).json({ error: '只能释放本团队的平台预约' });
  }

  completeReservation(db, reservation, 'Released');

  res.json({ success: true });
});

// 排队预约：对"即将释放"的平台(当前有活跃预约)，在释放前排队，一个平台仅一个团队。
// 当前使用团队释放(手动/自动)后，排队团队自动接替(建 active 预约)。
router.post('/queue', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { teamId, platformId, purpose, owner, isAdmin, isOwner, reserveEndAt } = req.body;
  if (!teamId || !platformId) return res.status(400).json({ error: 'teamId and platformId required' });

  const db = getDB();
  const team = db.prepare('SELECT * FROM teams WHERE id=?').get(teamId);
  if (!team) return res.status(404).json({ error: 'Team not found' });
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(platformId);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  // 平台须有"即将释放"的活跃预约(带 reserve_end_at 到期时间, 会自动释放), 否则无需排队可直接预约。
  // 长期预约(无 reserve_end_at)不会自动释放, 排了也接替不了, 故拦截。
  const willRelease = db.prepare(
    "SELECT COUNT(*) c FROM reservations WHERE platform_id=? AND status='active' AND reserve_end_at IS NOT NULL AND reserve_end_at<>''"
  ).get(platformId).c;
  if (willRelease === 0) return res.status(400).json({ error: '该平台当前为长期预约或无到期时间，不会自动释放，暂不可排队' });
  // 允许当前正在使用该平台的同一 domain(团队)继续排队同一平台——自动接替后延续使用。故不再拦截"排自己正在用的平台"。
  // 队列接替由 completeReservation 在释放时把排队团队 promote 为新的 active 预约。
  // 一个平台仅一个团队排队（DB UNIQUE(platform_id) 兜底）。
  const existing = db.prepare("SELECT q.*, t.display_name as team_name FROM reservation_queue q JOIN teams t ON t.id=q.team_id WHERE q.platform_id=? LIMIT 1").get(platformId);
  if (existing) return res.status(400).json({ error: `该平台已有团队排队(${existing.team_name})，每个平台仅允许一个团队排队` });

  // 预约方式: 传 reserveEndAt=按小时(时长1-24); 不传=长期。
  let mode = 'longterm', durationHours = null;
  if (reserveEndAt !== undefined && reserveEndAt !== null && reserveEndAt !== '') {
    const end = normalizeToLocalDT(reserveEndAt);
    if (!end) return res.status(400).json({ error: '排队预约到期时间格式不正确' });
    const now = nowLocal(db);
    const diffH = Math.round((new Date(end) - new Date(now)) / 3600000);
    if (diffH <= 0 || diffH > 24) return res.status(400).json({ error: '按小时排队预约时长需在 1-24 小时之间' });
    mode = 'hourly'; durationHours = diffH;
  }

  const currentStage = db.prepare("SELECT value FROM system_config WHERE key='current_stage'").get()?.value || 'BU';
  db.prepare(`INSERT INTO reservation_queue (platform_id, team_id, purpose, owner, mode, duration_hours)
              VALUES (?,?,?,?,?,?)`)
    .run(platformId, teamId, purpose || '', owner || team.owners.split(',')[0], mode, durationHours);

  db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?,'queue',?,?)")
    .run(platformId, teamId, `排队预约 ${purpose || ''}`.trim());

  res.json({ success: true, message: `${team.display_name} 已排队 ${platformId}，释放后将自动接替` });
});

// 取消排队：排队团队可取消自己的排队；admin 可取消任意排队。
router.post('/unqueue', (req, res) => {
  const { reservationId, isAdmin, teamId } = req.body;
  if (!reservationId) return res.status(400).json({ error: 'reservationId required' });

  const db = getDB();
  const q = db.prepare('SELECT * FROM reservation_queue WHERE id=?').get(reservationId);
  if (!q) return res.status(404).json({ error: '排队记录不存在' });
  if (!isAdmin && (teamId || '') !== q.team_id) return res.status(403).json({ error: '只能取消本团队的排队' });

  db.prepare('DELETE FROM reservation_queue WHERE id=?').run(reservationId);
  db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?,'unqueue',?,'取消排队')").run(q.platform_id, q.team_id);
  res.json({ success: true });
});

// 手动触发一次“到期自动释放”扫描（供运维/测试手动运行，也可由 index.js 定时调用）
router.post('/auto-release', (req, res) => {
  const n = sweepExpiredReservations();
  res.json({ success: true, released: n });
});

// 获取日志
router.get('/logs', (req, res) => {
  const db = getDB();
  const { platformId, limit = 50 } = req.query;
  let logs;
  if (platformId) {
    logs = db.prepare('SELECT pl.*, t.display_name as team_name FROM platform_logs pl LEFT JOIN teams t ON t.id=pl.team_id WHERE pl.platform_id=? ORDER BY pl.created_at DESC LIMIT ?').all(platformId, parseInt(limit));
  } else {
    logs = db.prepare('SELECT pl.*, t.display_name as team_name FROM platform_logs pl LEFT JOIN teams t ON t.id=pl.team_id ORDER BY pl.created_at DESC LIMIT ?').all(parseInt(limit));
  }
  res.json(logs);
});

// 获取预约平台历史记录 (含已完成): 平台/团队/负责人/用途/新建预约时间/释放预约时间/状态
router.get('/history', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDB();
  const project = req.query.project || (process.env.DEFAULT_PROJECT || 'default-project');
  const rows = db.prepare(`
    SELECT r.id, r.platform_id, p.label as platform_label, r.team_id,
           t.display_name as team_name, r.owner, r.purpose, r.status,
           r.started_at, r.ended_at, r.reserve_end_at, r.release_reason
    FROM reservations r
    JOIN platforms p ON p.id = r.platform_id
    JOIN teams t ON t.id = r.team_id
    WHERE p.project = ?
    ORDER BY (CASE WHEN r.ended_at IS NULL OR r.ended_at = '' THEN 1 ELSE 0 END), r.ended_at DESC, r.started_at DESC, r.id DESC
  `).all(project);
  res.json({ success: true, items: rows });
});

// 获取活跃预约摘要（按项目，用于 Gantt 图）
router.get('/active-summary', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const db = getDB();
  const project = req.query.project || (process.env.DEFAULT_PROJECT || 'default-project');
  const rows = db.prepare(`
    SELECT r.platform_id, p.label as platform_label, r.team_id,
           t.display_name as team_name, t.color as team_color,
           r.owner, r.purpose, r.started_at,
           COALESCE(r.ended_at, datetime('now','localtime')) as ended_at
    FROM reservations r
    JOIN platforms p ON p.id = r.platform_id
    JOIN teams t ON t.id = r.team_id
    WHERE r.status='active' AND p.project=?
    ORDER BY p.id, r.started_at
  `).all(project);
  res.json(rows);
});

module.exports = router;
module.exports.sweepExpiredReservations = sweepExpiredReservations;
module.exports.completeReservation = completeReservation;