const express = require('express');
const router = express.Router();
const { getDB } = require('../models/database');

// ============ 芯片-平台 一对一绑定约束 ============
/**
 * 绑定芯片 chipId 到平台 platformId（platformId 为 null/'' 表示解除绑定）。
 * 语义（双向唯一）：
 *   1. 一台平台最多装 1 颗芯片 —— 若目标平台已安装其他芯片，自动把它移入未分配
 *   2. 一颗芯片只属于 1 个平台 —— 芯片直接换绑（单列语义，离开原平台）
 * 返回被顶替掉的原平台芯片 asic_id（无则 null）。
 */
function assignChip(db, chipId, platformId) {
  let replacedAsic = null
  const target = platformId || null
  if (target) {
    const p = db.prepare('SELECT id, project FROM platforms WHERE id=?').get(target)
    if (!p) {
      const err = new Error('平台不存在: ' + target)
      err.status = 404
      throw err
    }
    const cur = db.prepare('SELECT id, asic_id FROM chips WHERE platform_id=? AND id<>?').get(target, chipId)
    if (cur) {
      // 目标平台已有其他芯片 → 顶替者移入未分配（project 保留其原项目）
      db.prepare("UPDATE chips SET platform_id=NULL, updated_at=datetime('now','localtime') WHERE id=?").run(cur.id)
      replacedAsic = cur.asic_id
    }
    // 绑定：chip.project 跟随目标平台 project
    db.prepare("UPDATE chips SET platform_id=?, project=?, updated_at=datetime('now','localtime') WHERE id=?").run(target, p.project, chipId)
  } else {
    // 解除绑定：保持 chip.project 不变（芯片仍归属该项目库存）
    db.prepare("UPDATE chips SET platform_id=?, updated_at=datetime('now','localtime') WHERE id=?").run(null, chipId)
  }
  return replacedAsic
}

// 获取芯片列表
router.get('/', (req, res) => {
  const db = getDB();
  const { platformId } = req.query;
  let chips;
  if (platformId) {
    chips = db.prepare('SELECT c.*, p.label as platform_label FROM chips c LEFT JOIN platforms p ON p.id=c.platform_id WHERE c.platform_id=? ORDER BY c.slot').all(platformId);
  } else {
    chips = db.prepare('SELECT c.*, p.label as platform_label FROM chips c LEFT JOIN platforms p ON p.id=c.platform_id ORDER BY c.created_at DESC').all();
  }
  res.json(chips);
});

// 获取单个芯片
router.get('/:id', (req, res) => {
  const db = getDB();
  const chip = db.prepare('SELECT c.*, p.label as platform_label FROM chips c JOIN platforms p ON p.id=c.platform_id WHERE c.id=?').get(req.params.id);
  if (!chip) return res.status(404).json({ error: 'Chip not found' });
  res.json(chip);
});

// 新增芯片（platformId 可为空，表示未分配平台）
router.post('/', (req, res) => {
  const { platformId, slot, serial, type, status, remark, asicId, uuid, mbistResult, ftStatus, sltStatus, project } = req.body;

  const db = getDB();
  // 如果指定了平台，验证平台存在
  let effectiveProject = project || (process.env.DEFAULT_PROJECT || 'DEFAULT-PROJECT')
  if (platformId) {
    const exists = db.prepare('SELECT project FROM platforms WHERE id=?').get(platformId);
    if (!exists) return res.status(404).json({ error: 'Platform not found' });
    effectiveProject = exists.project
  }

  const result = db.prepare(`
    INSERT INTO chips (platform_id, slot, serial, type, status, remark, asic_id, uuid, mbist_result, ft_status, slt_status, project)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(platformId || null, slot || '', serial || '', type || '', status || 'idle', remark || '', asicId || '', uuid || '', mbistResult || '', ftStatus || '', sltStatus || '', effectiveProject);

  // 新建即绑定平台时，同样保持“一平台一芯片”
  let replacedAsic = null
  if (platformId) {
    try {
      replacedAsic = assignChip(db, result.lastInsertRowid, platformId)
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message })
    }
  }

  res.json({ success: true, id: result.lastInsertRowid, replacedAsic });
});

// 更新芯片信息（可更新所属平台）
router.put('/:id', (req, res) => {
  const { platformId, slot, serial, type, status, remark, asicId, uuid, mbistResult, ftStatus, sltStatus } = req.body;
  const db = getDB();
  const chip = db.prepare('SELECT * FROM chips WHERE id=?').get(req.params.id);
  if (!chip) return res.status(404).json({ error: 'Chip not found' });

  // 如果指定了平台，验证存在
  if (platformId && platformId !== chip.platform_id) {
    const p = db.prepare('SELECT id FROM platforms WHERE id=?').get(platformId);
    if (!p) return res.status(404).json({ error: 'Platform not found' });
  }

  // 可选的：更新 platform_id（走一对一约束，占用平台时自动把原芯片移入未分配）
  let replacedAsic = null
  if (platformId !== undefined && platformId !== chip.platform_id) {
    try {
      replacedAsic = assignChip(db, chip.id, platformId)
    } catch (e) {
      return res.status(e.status || 500).json({ error: e.message })
    }
  }
  const newPlatformId = platformId !== undefined ? (platformId || null) : chip.platform_id;

  db.prepare(`
    UPDATE chips SET platform_id=?, slot=?, serial=?, type=?, status=?, remark=?, asic_id=?, uuid=?, mbist_result=?, ft_status=?, slt_status=?, updated_at=datetime('now','localtime')
    WHERE id=?
  `).run(
    newPlatformId,
    slot ?? chip.slot,
    serial ?? chip.serial,
    type ?? chip.type,
    status ?? chip.status,
    remark ?? chip.remark,
    asicId ?? chip.asic_id,
    uuid ?? chip.uuid,
    mbistResult ?? chip.mbist_result,
    ftStatus ?? chip.ft_status,
    sltStatus ?? chip.slt_status,
    req.params.id
  );

  res.json({ success: true });
});

// 删除芯片
router.delete('/:id', (req, res) => {
  const db = getDB();
  const chip = db.prepare('SELECT * FROM chips WHERE id=?').get(req.params.id);
  if (!chip) return res.status(404).json({ error: 'Chip not found' });
  db.prepare('DELETE FROM chips WHERE id=?').run(req.params.id);
  res.json({ success: true });
});

// 按 ASIC ID 绑定芯片到平台（一颗芯片只能绑定一个平台，一个平台只能装一颗芯片）
router.put('/by-asic/:asicId/bind', (req, res) => {
  const { asicId } = req.params;
  const { platformId } = req.body; // null/空 表示解除绑定
  const db = getDB();
  const chip = db.prepare('SELECT id FROM chips WHERE asic_id=?').get(asicId);
  if (!chip) return res.status(404).json({ error: 'Chip not found' });
  let replacedAsic = null;
  try {
    replacedAsic = assignChip(db, chip.id, platformId);
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
  res.json({ success: true, chipId: chip.id, platformId: platformId || null, replacedAsic });
});

module.exports = router;