const express = require('express');
const router = express.Router();
const { getDB } = require('../models/database');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// 实验室位置白名单 —— 只有三个合法值，禁止其他值写入（2026-08-11 要求）
// 2026-11-02: "其他" 更名为 "健康城102"（三楼以外的实验室位置统一写 健康城102）
const LEGAL_LOCATIONS = ['十楼', '三楼', '健康城102'];
const LEGACY_LOCATION_RENAME = { '其他': '健康城102' };

const LEGAL_TYPES = ['socket', 'solder_down', 'oam'];

function isLegalType(v) {
  if (v === undefined || v === null || v === '') return true;   // 未传=不修改
  return LEGAL_TYPES.includes(v);
}
function typeErr(v) {
  return `平台类型只能是: ${LEGAL_TYPES.join(' / ')} (收到 "${v}")`;
}

function isLegalLocation(v) {
  if (v === undefined || v === null) return true;   // 未传=不修改
  if (v === '') return true;                        // 清空允许（新建平台默认无位置）
  return LEGAL_LOCATIONS.includes(v) || Object.prototype.hasOwnProperty.call(LEGACY_LOCATION_RENAME, v);
}
function normalizeLocation(v) {
  // 历史值「其他」自动改名为「健康城102」，其余原样返回
  if (v === undefined || v === null) return v;
  return LEGACY_LOCATION_RENAME[v] || v;
}
function locationErr(v) {
  return `实验室位置只能是: ${LEGAL_LOCATIONS.join(' / ')} (收到 "${v}")`;
}

// 获取所有平台（含当前占用团队）
router.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  const db = getDB();
  const currentStage = db.prepare("SELECT value FROM system_config WHERE key='current_stage'").get()?.value || 'BU';

  const platforms = db.prepare('SELECT * FROM platforms ORDER BY LENGTH(label), label').all();

  // 为每个平台获取当前占用团队
  const getActiveTeams = db.prepare(`
    SELECT DISTINCT r.team_id, t.display_name as team_name, t.color as team_color, r.owner, r.purpose
    FROM reservations r
    JOIN teams t ON t.id = r.team_id
    WHERE r.platform_id=? AND r.status='active'
  `);
  const getAllocTeams = db.prepare(`
      SELECT DISTINCT da.team_id, t.display_name as team_name, t.color as team_color
      FROM day_allocations da
      JOIN teams t ON t.id = da.team_id
      WHERE da.platform_id=? AND da.stage_id=?
    `);

  const result = platforms.map(p => {
    const activeTeams = getActiveTeams.all(p.id);

    // 查找当前阶段哪些团队分配了此平台
    const allocTeams = getAllocTeams.all(p.id, currentStage);

    // 获取未绑定本项目的芯片 + 已绑定到当前平台的芯片（用于 ASIC ID 下拉选择，一颗芯片只能属于一个平台）
    const chips = db.prepare("SELECT asic_id, platform_id FROM chips WHERE (platform_id=? OR (platform_id IS NULL AND project=?)) AND asic_id IS NOT NULL AND asic_id!=''").all(p.id, p.project);
    // 是否已通过「获取ASIC」功能更新过（platform_logs 有 fetch_asic 成功记录）
    const fetched = db.prepare("SELECT created_at FROM platform_logs WHERE platform_id=? AND action='fetch_asic' ORDER BY id DESC LIMIT 1").get(p.id);

    return {
      ...p,
      activeTeams,
      allocatedTeams: allocTeams,
      chips,
      asicUpdated: !!fetched,
      asicUpdatedAt: fetched ? fetched.created_at : '',
      config: safeJSON(p.config_json)
    };
  });

  res.json({ platforms: result, currentStage });
});

// 获取单个平台详情
router.get('/:id', (req, res) => {
  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  const logs = db.prepare(`
    SELECT pl.*, t.display_name as team_name
    FROM platform_logs pl
    LEFT JOIN teams t ON t.id = pl.team_id
    WHERE pl.platform_id=? ORDER BY pl.created_at DESC LIMIT 20
  `).all(platform.id);
  const reservations = db.prepare(`
    SELECT r.*, t.display_name as team_name
    FROM reservations r
    JOIN teams t ON t.id = r.team_id
    WHERE r.platform_id=? ORDER BY r.created_at DESC LIMIT 20
  `).all(platform.id);
  const chips = db.prepare('SELECT * FROM chips WHERE platform_id=? ORDER BY slot').all(platform.id);

  res.json({ ...platform, config: safeJSON(platform.config_json), logs, reservations, chips });
});

// 更新平台基本信息（type, location, label 等）
router.patch('/:id', (req, res) => {
  const { type, location, label } = req.body;
  if (location !== undefined && !isLegalLocation(location)) {
    return res.status(400).json({ error: locationErr(location) });
  }
  if (type !== undefined && !isLegalType(type)) {
    return res.status(400).json({ error: typeErr(type) });
  }
  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });
  const updates = [];
  const params = [];
  if (type !== undefined) { updates.push('type=?'); params.push(type); }
  if (location !== undefined) { updates.push('location=?'); params.push(normalizeLocation(location)); }
  if (label !== undefined) { updates.push('label=?'); params.push(label); }
  if (updates.length) {
    params.push(req.params.id);
    db.prepare(`UPDATE platforms SET ${updates.join(',')}, updated_at=datetime('now','localtime') WHERE id=?`).run(...params);
  }
  res.json({ success: true });
});

// 更新平台状态
router.patch('/:id/status', (req, res) => {
  const { status, detail } = req.body;
  if (!status) return res.status(400).json({ error: 'status required' });

  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  db.prepare("UPDATE platforms SET status=?, updated_at=datetime('now','localtime') WHERE id=?").run(status, req.params.id);
  db.prepare("INSERT INTO platform_logs (platform_id, action, detail) VALUES (?,'maintenance',?)").run(req.params.id, detail || `Status changed to ${status}`);

  // 如果改为空闲或维护，释放该平台所有活跃预约
  if (status === 'idle' || status === 'maintenance') {
    const activeRes = db.prepare("SELECT id FROM reservations WHERE platform_id=? AND status='active'").all(req.params.id);
    for (const r of activeRes) {
      db.prepare("UPDATE reservations SET status='cancelled', updated_at=datetime('now','localtime') WHERE id=?").run(r.id);
    }
  }

  res.json({ success: true });
});

// 创建新平台
router.post('/', (req, res) => {
  const { id, label, project, config, location, type, status } = req.body;
  if (!id || !label) return res.status(400).json({ error: 'id and label required' });
  if (location !== undefined && location !== null && !isLegalLocation(location)) {
    return res.status(400).json({ error: locationErr(location) });
  }
  if (type !== undefined && !isLegalType(type)) {
    return res.status(400).json({ error: typeErr(type) });
  }

  const db = getDB();
  const existing = db.prepare('SELECT id FROM platforms WHERE id=?').get(id);
  if (existing) return res.status(409).json({ error: 'Platform already exists' });

  const conflict = findJtagConflict(db, null, config);
  if (conflict) return res.status(400).json({ error: `JTAG ${conflict.box} 已被平台 ${conflict.label} 绑定，一个 JTAG 只能绑定一个平台` });

  db.prepare("INSERT INTO platforms (id, label, type, project, location, config_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, label, type || 'socket', project || (process.env.DEFAULT_PROJECT || 'default-project'), normalizeLocation(location) || '', JSON.stringify(config || {}), status || 'idle');
  res.json({ success: true, id });
});

// 更新平台配置
router.patch('/:id/config', (req, res) => {
  const { config, location } = req.body;
  if (!config) return res.status(400).json({ error: 'config required' });
  if (location !== undefined && !isLegalLocation(location)) {
    return res.status(400).json({ error: locationErr(location) });
  }

  const db = getDB();
  const conflict = findJtagConflict(db, req.params.id, config);
  if (conflict) return res.status(400).json({ error: `JTAG ${conflict.box} 已被平台 ${conflict.label} 绑定，一个 JTAG 只能绑定一个平台` });

  if (location !== undefined) {
    db.prepare("UPDATE platforms SET location=?, config_json=?, updated_at=datetime('now','localtime') WHERE id=?")
      .run(normalizeLocation(location), JSON.stringify(config), req.params.id);
  } else {
    db.prepare("UPDATE platforms SET config_json=?, updated_at=datetime('now','localtime') WHERE id=?").run(JSON.stringify(config), req.params.id);
  }
  res.json({ success: true });
});

// 更新平台 tag（专用标记，如 "JT tuning" / "M tuning" / "Profiling" / "Serdes调优"）
// 有 tag 的平台不参与空闲计时与自动释放（排除在回收规则之外）
router.patch('/:id/tags', (req, res) => {
  const { tags } = req.body || {};
  if (!Array.isArray(tags)) return res.status(400).json({ error: 'tags array required' });
  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });
  const clean = Array.from(new Set(tags.map(t => String(t || '').trim()).filter(Boolean))).slice(0, 8);
  const cfg = safeJSON(platform.config_json);
  if (clean.length) cfg.tags = clean; else delete cfg.tags;
  db.prepare("UPDATE platforms SET config_json=?, updated_at=datetime('now','localtime') WHERE id=?").run(JSON.stringify(cfg), req.params.id);
  db.prepare("INSERT INTO platform_logs (platform_id, action, detail) VALUES (?, 'tag', ?)").run(req.params.id, clean.length ? ('tags = ' + clean.join(' / ') + '（有 tag → 不参与空闲计时/自动释放）') : 'tags 清空（恢复常规空闲规则）');
  res.json({ success: true, tags: clean });
});

// 删除平台（管理员）
router.delete('/:id', (req, res) => {
  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  db.prepare("DELETE FROM reservations WHERE platform_id=?").run(req.params.id);
  db.prepare("DELETE FROM chips WHERE platform_id=?").run(req.params.id);
  db.prepare("DELETE FROM platform_logs WHERE platform_id=?").run(req.params.id);
  db.prepare("DELETE FROM platforms WHERE id=?").run(req.params.id);

  res.json({ success: true });
});

// 更新平台所分配的团队（管理员，用于当前stage）
router.put('/:id/allocate-teams', (req, res) => {
  const { teamIds, stageId } = req.body;
  if (!Array.isArray(teamIds)) return res.status(400).json({ error: 'teamIds array required' });

  const db = getDB();
  const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!platform) return res.status(404).json({ error: 'Platform not found' });

  const stage = stageId || db.prepare("SELECT value FROM system_config WHERE key='current_stage'").get()?.value || 'BU';

  // 对于每个选中的团队，在该stage下为该平台做分配（追加或创建）
  const upsert = db.prepare(`
    INSERT INTO stage_allocations (stage_id, team_id, platforms, slot_mode, priority)
    VALUES (?, ?, ?, 'shared', 1)
    ON CONFLICT(stage_id, team_id) DO UPDATE SET
      platforms = CASE
        WHEN instr(',' || platforms || ',', ',' || ? || ',') > 0 THEN platforms
        ELSE platforms || ',' || ?
      END,
      slot_mode = 'shared'
  `);

  // 先移除该平台在stage分配中所有团队的记录中（从platforms字段中移除）
  const oldAllocs = db.prepare('SELECT * FROM stage_allocations WHERE stage_id=?').all(stage);
  for (const alloc of oldAllocs) {
    const platList = (alloc.platforms || '').split(',').filter(Boolean);
    const idx = platList.indexOf(req.params.id);
    if (idx >= 0) {
      platList.splice(idx, 1);
      const newPlats = platList.join(',');
      if (newPlats) {
        db.prepare('UPDATE stage_allocations SET platforms=? WHERE id=?').run(newPlats, alloc.id);
      } else {
        db.prepare('DELETE FROM stage_allocations WHERE id=?').run(alloc.id);
      }
    }
  }

  // 为每个选中的团队添加该平台
  for (const tid of teamIds) {
    const existing = db.prepare('SELECT * FROM stage_allocations WHERE stage_id=? AND team_id=?').get(stage, tid);
    if (existing) {
      const plats = (existing.platforms || '').split(',').filter(Boolean);
      if (!plats.includes(req.params.id)) {
        plats.push(req.params.id);
        db.prepare('UPDATE stage_allocations SET platforms=? WHERE id=?').run(plats.join(','), existing.id);
      }
    } else {
      upsert.run(stage, tid, req.params.id, req.params.id);
    }
  }

  res.json({ success: true, message: `Platform ${req.params.id} team allocation updated` });
});

function safeJSON(str) {
  try { return JSON.parse(str); } catch(e) { return {}; }
}

// 一个 JTAG 盒子只能绑定一个平台（独占校验）
function findJtagConflict(db, excludePlatformId, config) {
  const box = ((config && config.jtag_box) || '').trim();
  if (!box) return null;
  const rows = db.prepare('SELECT id, label, config_json FROM platforms WHERE id != ?').all(String(excludePlatformId || ''));
  for (const r of rows) {
    const rc = safeJSON(r.config_json);
    if (((rc.jtag_box) || '').trim() === box) {
      return { box, platformId: r.id, label: r.label };
    }
  }
  return null;
}

// ===== 获取平台 ASIC ID（admin 触发）=====
// 流程：SSH 平台 OS IP → 同步(或 clone) 仓库 BR_DEBUG_REPO_URL（默认占位地址）→ cd br_debug && sudo ./build.sh
//       → sudo ./gpu_debugger --get_id（不支持时回退 --get_asic）→ 解析 ASIC_ID → 写回平台绑定的 chip
const ASIC_FETCH_LOCKS = new Set();

function readGitlabToken() {
  try {
    const cred = fs.readFileSync(path.join(os.homedir(), '.git-credentials'), 'utf8');
    const m = cred.match(/https:\/\/oauth2:([^@\s]+)@[^\/\s]+/);
    return m ? m[1] : '';
  } catch (e) { return ''; }
}

function runAsicFetcher(payload, timeoutMs) {
  return new Promise((resolve) => {
    const helper = process.env.HW_ASIC_FETCH_HELPER || path.join(__dirname, '..', 'utils', 'fetch_asic.py');
    let cmd, args;
    if (process.env.HW_ASIC_FETCH_CMD) { cmd = process.env.HW_ASIC_FETCH_CMD; args = []; }
    else { cmd = process.env.PYTHON_BIN || 'python3'; args = [helper]; }
    let child;
    try { child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ ok: false, error: '无法启动 ASIC 获取脚本: ' + e.message }); }
    let out = '', err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop() || ''); } catch (e) {}
      if (!j) j = { ok: false, error: 'ASIC 获取脚本输出不可解析 (rc=' + code + '): ' + String(err || out).slice(0, 300) };
      resolve(j);
    });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: '无法启动 ASIC 获取脚本: ' + e.message }); });
    try { child.stdin.write(JSON.stringify(payload)); child.stdin.end(); } catch (e) {}
  });
}

function writeAsicToPlatform(db, platform, asicId) {
  const existing = db.prepare(
    "SELECT * FROM chips WHERE platform_id=? ORDER BY CASE WHEN asic_id IS NOT NULL AND asic_id<>'' THEN 0 ELSE 1 END, id LIMIT 1"
  ).get(platform.id);
  if (existing) {
    db.prepare("UPDATE chips SET asic_id=?, updated_at=datetime('now','localtime') WHERE id=?").run(asicId, existing.id);
    return { chipId: existing.id, created: false };
  }
  const r = db.prepare(
    "INSERT INTO chips (platform_id, asic_id, project, status, remark) VALUES (?,?,?,'idle',?)"
  ).run(platform.id, asicId, platform.project || (process.env.DEFAULT_PROJECT || 'default-project'), 'auto fetched by gpu_debugger');
  return { chipId: Number(r.lastInsertRowid), created: true };
}

// 获取单个平台 ASIC ID 的核心逻辑（单平台 & 批量共用；返回 {ok, status?, error?, asicId?, ...}）
async function fetchAsicCore(db, platform) {
  const id = platform.id;
  let cfg = {};
  try { cfg = JSON.parse(platform.config_json || '{}'); } catch (e) {}
  const host = String(cfg.ip || '').trim();
  const username = String(cfg.os_user || '').trim() || 'root';
  const password = String(cfg.os_pass || '');
  if (!host) return { ok: false, status: 400, error: '该平台未配置 OS IP，请先补全 OS IP 后再获取 ASIC ID' };
  if (!password) return { ok: false, status: 400, error: '该平台未配置 OS 密码，无法 SSH 登录获取 ASIC ID' };
  if (ASIC_FETCH_LOCKS.has(id)) return { ok: false, status: 409, error: '该平台正在获取 ASIC ID，请稍候' };
  ASIC_FETCH_LOCKS.add(id);
  try {
    const payload = {
      host, port: 22, username, password,
      gitlabToken: process.env.GITLAB_TOKEN || readGitlabToken(),
      repoUrl: process.env.BR_DEBUG_REPO_URL || 'https://git.example.com/software/br_debug.git',
      branch: process.env.BR_DEBUG_BRANCH || 'HEAD',
      repoDir: process.env.BR_DEBUG_DIR || '~/br_debug',
      buildTimeoutSec: Number(process.env.ASIC_BUILD_TIMEOUT_SEC || 900)
    };
    const result = await runAsicFetcher(payload, (Number(payload.buildTimeoutSec) + 180) * 1000);
    if (!result || !result.ok || !result.asicId) {
      return {
        ok: false, status: 500,
        error: (result && result.error) || '获取 ASIC ID 失败',
        steps: (result && result.steps) || [],
        outputTail: (result && result.outputTail) || ''
      };
    }
    const wr = writeAsicToPlatform(db, platform, result.asicId);
    try {
      db.prepare("INSERT INTO platform_logs (platform_id, action, detail) VALUES (?,?,?)")
        .run(id, 'fetch_asic', 'ASIC ID: ' + result.asicId + ' (gpu_debugger)');
    } catch (e) { /* 日志失败不影响结果 */ }
    return {
      ok: true, asicId: result.asicId,
      chipId: wr.chipId, chipCreated: wr.created,
      elapsedSec: result.elapsedSec || 0,
      steps: result.steps || [], outputTail: result.outputTail || ''
    };
  } finally {
    ASIC_FETCH_LOCKS.delete(id);
  }
}

router.post('/:id/fetch-asic', async (req, res) => {
  const id = req.params.id;
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    if (!req.body || (req.body.isAdmin !== true && req.body.isOwner !== true)) {
      return res.status(403).json({ success: false, error: '仅管理员或 Domain Owner 可触发获取 ASIC ID' });
    }
    const db = getDB();
    const platform = db.prepare('SELECT * FROM platforms WHERE id=?').get(id);
    if (!platform) return res.status(404).json({ success: false, error: 'Platform not found' });
    const r = await fetchAsicCore(db, platform);
    if (!r.ok) {
      return res.status(r.status || 500).json({
        success: false, error: r.error || '获取 ASIC ID 失败',
        steps: r.steps || [], outputTail: r.outputTail || ''
      });
    }
    res.json({
      success: true, platformId: id, asicId: r.asicId,
      chipId: r.chipId, chipCreated: r.chipCreated,
      elapsedSec: r.elapsedSec, steps: r.steps, outputTail: r.outputTail
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// 一键获取当前项目所有平台 ASIC ID（仅 admin）：并发 3，逐个返回成功/失败及原因
router.post('/fetch-asic-all', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    if (!req.body || req.body.isAdmin !== true) {
      return res.status(403).json({ success: false, error: '仅管理员可一键获取所有平台 ASIC ID' });
    }
    const db = getDB();
    const project = String(req.body.project || '').trim();
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(String) : null;
    let plats = db.prepare('SELECT * FROM platforms ORDER BY LENGTH(label), label').all();
    if (project) plats = plats.filter(p => p.project === project);
    if (ids && ids.length) plats = plats.filter(p => ids.indexOf(p.id) >= 0);

    const concurrency = Math.max(1, Math.min(5, Number(process.env.ASIC_BATCH_CONCURRENCY || 3)));
    const t0 = Date.now();
    // 维护中（maintenance）的平台不参与获取，标记为「跳过」而不是失败
    const results = plats.map(p => (p.status === 'maintenance')
      ? { platformId: p.id, label: p.label || p.id, ok: false, skipped: true, asicId: '', error: '平台状态为维护中，已跳过', detail: '', elapsedSec: 0 }
      : null);
    const work = [];
    plats.forEach((p, i) => { if (p.status !== 'maintenance') work.push({ p, i }); });
    let next = 0;
    async function worker() {
      while (true) {
        const idx = next++;
        if (idx >= work.length) return;
        const { p, i } = work[idx];
        const st = Date.now();
        try {
          const r = await fetchAsicCore(db, p);
          const failDetail = r.ok ? '' : ((r.steps && r.steps.length ? r.steps[r.steps.length - 1].detail : '') || '');
          results[i] = {
            platformId: p.id, label: p.label || p.id, ok: !!r.ok, skipped: false,
            asicId: r.asicId || '', error: r.ok ? '' : (r.error || '获取失败'),
            detail: failDetail ? String(failDetail).slice(-500) : '',
            elapsedSec: r.elapsedSec != null ? r.elapsedSec : Math.round((Date.now() - st) / 100) / 10
          };
        } catch (e) {
          results[i] = {
            platformId: p.id, label: p.label || p.id, ok: false, skipped: false, asicId: '',
            error: e.message || String(e), detail: '',
            elapsedSec: Math.round((Date.now() - st) / 100) / 10
          };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, work.length)) }, worker));

    const okList = results.filter(r => r && r.ok);
    const skipList = results.filter(r => r && r.skipped);
    const failList = results.filter(r => r && !r.ok && !r.skipped);
    const summary = {
      success: true, project, total: plats.length,
      successCount: okList.length, failCount: failList.length, skippedCount: skipList.length,
      elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
      results
    };
    // 落盘最近一次批量结果（便于事后分析失败原因）
    try {
      const outFile = path.join(__dirname, '..', 'data', 'asic_batch_last.json');
      fs.writeFileSync(outFile, JSON.stringify(Object.assign({ at: new Date().toISOString() }, summary), null, 2));
    } catch (e) { /* 落盘失败不影响返回 */ }
    failList.forEach(r => console.log('[asic-batch] FAIL ' + r.platformId + ': ' + r.error));
    res.json(summary);
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

module.exports = router;