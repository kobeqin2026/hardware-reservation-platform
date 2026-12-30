const express = require('express');
const path = require('path');
const fs = require('fs');
const dns = require('dns').promises;
const { spawn } = require('child_process');
const { getDB } = require('../models/database');
const { completeReservation } = require('./reservations');

const router = express.Router();

// ===== 平台真实使用状态探针（第 1 步：只读采集 + 看板展示 BU10；不写库、不回收）=====
// 通过 SSH 登录平台 OS IP，采集 who -u / ps / loadavg / GPU util。

const NO_STORE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0'
};

function safeJSON(s) {
  try { return JSON.parse(s || '{}'); } catch (e) { return {}; }
}

function runProbe(payload, timeoutMs) {
  return new Promise((resolve) => {
    const helper = process.env.HW_USAGE_PROBE_HELPER || path.join(__dirname, '..', 'utils', 'usage_probe.py');
    const cmd = process.env.PYTHON_BIN || 'python3';
    let child;
    try { child = spawn(cmd, [helper], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ ok: false, error: '无法启动使用探针: ' + e.message }); }
    let out = '', err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop() || ''); } catch (e) {}
      if (!j) j = { ok: false, error: '探针输出不可解析 (rc=' + code + '): ' + String(err || out).slice(0, 300) };
      resolve(j);
    });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: '无法启动使用探针: ' + e.message }); });
    try { child.stdin.write(JSON.stringify(payload)); child.stdin.end(); } catch (e) {}
  });
}

// 监控专用 SSH 私钥（与平台密码解耦）：默认 ~/.ssh/id_ed25519_hwusage
function usageKeyFile() {
  return process.env.HW_USAGE_SSH_KEY || path.join(process.env.HOME || '', '.ssh', 'id_ed25519_hwusage');
}
function usagePublicKey() {
  const f = process.env.HW_USAGE_SSH_PUBKEY || (usageKeyFile() + '.pub');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { return ''; }
}
function usageKeyFromIp() {
  return process.env.HW_USAGE_KEY_FROM_IP || '';
}

function runDeployKey(payload, timeoutMs) {
  return new Promise((resolve) => {
    const helper = process.env.HW_USAGE_DEPLOY_HELPER || path.join(__dirname, '..', 'utils', 'usage_deploy_key.py');
    const cmd = process.env.PYTHON_BIN || 'python3';
    let child;
    try { child = spawn(cmd, [helper], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ ok: false, error: '无法启动下发脚本: ' + e.message }); }
    let out = '', err = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out.trim().split('\n').filter(Boolean).pop() || ''); } catch (e) {}
      if (!j) j = { ok: false, error: '下发脚本输出不可解析 (rc=' + code + '): ' + String(err || out).slice(0, 300) };
      resolve(j);
    });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: '无法启动下发脚本: ' + e.message }); });
    try { child.stdin.write(JSON.stringify(payload)); child.stdin.end(); } catch (e) {}
  });
}

async function probePlatform(db, platform) {
  const cfg = safeJSON(platform.config_json);
  const host = String(cfg.ip || '').trim();
  const username = String(cfg.os_user || '').trim() || 'br288';
  const password = String(cfg.os_pass || '');
  const base = { platform_id: platform.id, label: platform.label, project: platform.project, status: platform.status, host, user: username };
  if (!host) return Object.assign(base, { ok: false, error: '未配置 OS IP' });
  if (!password) return Object.assign(base, { ok: false, error: '未配置 OS 密码' });
  const keyFile = usageKeyFile();
  const hasKey = fs.existsSync(keyFile);
  if (!password && !hasKey) return Object.assign(base, { ok: false, error: '未配置 OS 密码，也没有监控密钥' });
  const timeoutSec = 12;
  const r = await runProbe({ host, port: 22, username, password, keyFile, timeoutSec }, (timeoutSec + 10) * 1000);
  return Object.assign(base, r);
}

// 并发受限的批量执行
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---------- 登录来源 IP → PC 名 → 工号 → 姓名（实际使用人） ----------
// PTR 记录形如 NB-E01234-01.example.com → 工号 E01234；姓名用 JIRA user/picker 反查并缓存。
const EMP_RE = /(?:^|[-_.])([EV]\d{5})(?=[-_.]|$)/i;
const ipInfoCache = new Map();  // ip -> {ts, hostname, emp_id}
const empNameCache = new Map(); // emp_id -> {ts, name}
const lastPersonByPlatform = new Map(); // platform_id -> 最近一次有会话时的人（会话断开后的兜底）
const LAST_PERSON_FILE = path.join(__dirname, '..', 'data', 'usage_last_person.json');
try {
  const j = JSON.parse(fs.readFileSync(LAST_PERSON_FILE, 'utf8') || '{}');
  Object.keys(j).forEach(k => lastPersonByPlatform.set(k, j[k]));
} catch (e) { /* 首次运行没有该文件 */ }
function saveLastPersons() {
  try { fs.writeFileSync(LAST_PERSON_FILE, JSON.stringify(Object.fromEntries(lastPersonByPlatform), null, 1)); } catch (e) {}
}
const IP_TTL_MS = 10 * 60 * 1000;
const NAME_TTL_MS = 12 * 3600 * 1000;

let _jiraCreds = null;
function jiraCreds() {
  if (_jiraCreds) return _jiraCreds;
  const creds = { base: process.env.JIRA_BASE_URL || '', pat: process.env.JIRA_PAT || '' };
  if (!creds.base || !creds.pat) {
    try {
      const f = path.join(process.env.HOME || '', 'skills', '.env');
      if (fs.existsSync(f)) {
        fs.readFileSync(f, 'utf8').split('\n').forEach(line => {
          const l = line.trim();
          if (!l || l.startsWith('#') || l.indexOf('=') < 0) return;
          const i = l.indexOf('=');
          const k = l.slice(0, i).trim(), v = l.slice(i + 1).trim().replace(/^["']|["']$/g, '');
          if (k === 'JIRA_BASE_URL' && !creds.base) creds.base = v;
          if (k === 'JIRA_PAT' && !creds.pat) creds.pat = v;
        });
      }
    } catch (e) { /* 忽略，缺凭据时只显示工号 */ }
  }
  _jiraCreds = creds;
  return creds;
}

async function reverseLookup(ip) {
  const hit = ipInfoCache.get(ip);
  if (hit && Date.now() - hit.ts < IP_TTL_MS) return hit;
  const info = { ts: Date.now(), hostname: '', emp_id: '' };
  if (ip) {
    try {
      const names = await Promise.race([
        dns.reverse(ip),
        new Promise((_, rej) => setTimeout(() => rej(new Error('dns timeout')), 1500)),
      ]);
      const host = (names && names[0]) ? String(names[0]) : '';
      info.hostname = host;
      const m = host.match(EMP_RE);
      info.emp_id = m ? m[1].toUpperCase() : '';
    } catch (e) { /* PTR 不存在或超时：留空 */ }
  }
  ipInfoCache.set(ip, info);
  return info;
}

async function empName(empId) {
  if (!empId) return '';
  const hit = empNameCache.get(empId);
  if (hit && Date.now() - hit.ts < NAME_TTL_MS) return hit.name;
  let name = '';
  const { base, pat } = jiraCreds();
  if (base && pat) {
    try {
      const r = await Promise.race([
        fetch(base.replace(/\/$/, '') + '/rest/api/2/user/picker?query=' + encodeURIComponent(empId),
              { headers: { Authorization: 'Bearer ' + pat, Accept: 'application/json' } }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('jira timeout')), 2500)),
      ]);
      if (r.ok) {
        const j = await r.json();
        const users = j.users || [];
        const exact = users.find(u => String(u.name || '').toUpperCase() === empId) || users[0];
        if (exact) name = exact.displayName || '';
      }
    } catch (e) { /* JIRA 不可用时只显示工号 */ }
  }
  empNameCache.set(empId, { ts: Date.now(), name });
  return name;
}

// 给会话/非交互连接/进程补上 PC 名 / 工号 / 姓名，并汇总「实际使用人」
async function enrichPersons(usage) {
  const sessions = usage.sessions || [];
  const sshPeers = usage.ssh_peers || [];     // 非交互 SSH（notty）连接的来源 IP
  const lastLogins = usage.last_logins || []; // last -F 历史登录记录

  const uniqIps = Array.from(new Set(sessions.map(s => s.from).concat(sshPeers).filter(Boolean)));
  const lookup = {};
  await Promise.all(uniqIps.map(async ip => { lookup[ip] = await reverseLookup(ip); }));
  const emps = Array.from(new Set(Object.values(lookup).map(v => v.emp_id).filter(Boolean)));
  const names = {};
  await Promise.all(emps.map(async e => { names[e] = await empName(e); }));
  const fmtPerson = (emp) => emp ? (names[emp] ? names[emp] + ' (' + emp + ')' : emp) : '';

  for (const s of sessions) {
    const info = lookup[s.from] || {};
    s.pc = info.hostname || '';
    s.emp_id = info.emp_id || '';
    s.person = fmtPerson(s.emp_id);
  }
  // 非交互 SSH 连接（sshd: user@notty），如 CI / 脚本 ssh 直接跑测试
  const conns = sshPeers.map(ip => {
    const info = lookup[ip] || {};
    return { from: ip, pc: info.hostname || '', emp_id: info.emp_id || '', person: fmtPerson(info.emp_id) };
  });
  usage.ssh_conns = conns;

  const sessionPersons = Array.from(new Set(sessions.map(s => s.emp_id).filter(Boolean)));
  const allPersons = Array.from(new Set(sessionPersons.concat(conns.map(c => c.emp_id).filter(Boolean))));
  const pid = usage.platform_id || '';
  const knownFirst = sessions.find(x => x.emp_id) || conns.find(c => c.emp_id);
  if (pid && knownFirst) {
    lastPersonByPlatform.set(pid, { emp_id: knownFirst.emp_id, name: names[knownFirst.emp_id] || '', pc: knownFirst.pc || '', from: knownFirst.from || '', ts: Date.now() });
    saveLastPersons();
  }
  const lastP = pid ? lastPersonByPlatform.get(pid) : null;
  const lastLogin = (lastLogins[0] && lastLogins[0].from) ? lastLogins[0] : null;
  if (lastLogin) {
    if (!lookup[lastLogin.from]) lookup[lastLogin.from] = await reverseLookup(lastLogin.from);
    const e = (lookup[lastLogin.from] || {}).emp_id || '';
    if (e && !names[e]) names[e] = await empName(e);
  }

  // 会话登录时间（who -u 输出形如 "Dec 29 13:39"，补当前年份，跨年回退一年）
  const nowTs = Date.parse(String(usage.sampled_at || '').replace(' ', 'T')) || Date.now();
  const y0 = new Date(nowTs).getFullYear();
  const parseLoginTs = (str) => {
    const m = String(str || '').trim().match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2})$/);
    if (!m) return 0;
    let t = Date.parse(m[1] + ' ' + m[2] + ' ' + y0 + ' ' + m[3]);
    if (!isNaN(t) && t > nowTs + 24 * 3600 * 1000) t = Date.parse(m[1] + ' ' + m[2] + ' ' + (y0 - 1) + ' ' + m[3]);
    return isNaN(t) ? 0 : t;
  };
  const sessionLogin = sessions.map(s => ({ s, t: parseLoginTs(s.login) })).filter(x => x.t);

  for (const pr of (usage.procs || [])) {
    pr.pc = ''; pr.emp_id = ''; pr.person = ''; pr.via = '';
    // 1) 有控制终端 → 匹配当前 who 会话
    const sess = sessions.find(x => x.tty && pr.tty && pr.tty !== '?' && x.tty === pr.tty);
    if (sess) {
      pr.pc = sess.pc || ''; pr.emp_id = sess.emp_id || ''; pr.person = sess.person || ''; pr.via = 'tty';
    }
    // 2) 非交互 SSH 跑起来的（sshd: user@notty 链）→ 唯一的其它 SSH 连接来源 IP
    if (!pr.emp_id && pr.foreign_ssh && conns.length === 1 && conns[0].emp_id) {
      const c = conns[0];
      pr.pc = c.pc; pr.emp_id = c.emp_id; pr.person = c.person; pr.via = 'ssh';
    }
    // 3) 游离进程（无 tty / 无 ssh 链，nohup 之类）：归给"进程启动前最后一个已登录且还挂着"的人
    if (!pr.emp_id && sessionLogin.length) {
      const pStart = nowTs - (Number(pr.etimes) || 0) * 1000;
      const prior = sessionLogin.filter(x => x.s.emp_id && x.t <= pStart + 5000).sort((a, b) => b.t - a.t)[0];
      if (prior) {
        pr.pc = prior.s.pc || ''; pr.emp_id = prior.s.emp_id || ''; pr.person = prior.s.person || '';
        pr.via = 'login-time'; pr.inferred = true;
      }
    }
    // 3.5) 当时只有一个登录人 → 推测归他
    if (!pr.emp_id && sessionPersons.length === 1) {
      const only = sessions.find(x => x.emp_id === sessionPersons[0]);
      pr.pc = only.pc || ''; pr.emp_id = only.emp_id || ''; pr.person = only.person || '';
      pr.via = 'single-session'; pr.inferred = true;
    }
    // 4) 最近一次历史登录（last -F）来源 IP 可解析 → 归他（仅当平台上当前只有一个人在线时，多人同时在线时不乱猜）
    if (!pr.emp_id && lastLogin && allPersons.length <= 1) {
      const info = lookup[lastLogin.from] || {};
      const eid = info.emp_id || '';
      if (eid) {
        pr.pc = info.hostname || ''; pr.emp_id = eid; pr.person = fmtPerson(eid);
        pr.via = 'last-login'; pr.inferred = true;
      }
    }
    // 5) 记忆兜底（12h 内最近登录/连接的人），同样只在单人场景下用
    if (!pr.emp_id && lastP && allPersons.length <= 1 && (Date.now() - lastP.ts) < 12 * 3600 * 1000) {
      pr.pc = lastP.pc || ''; pr.emp_id = lastP.emp_id || '';
      pr.person = lastP.emp_id ? (lastP.name ? lastP.name + ' (' + lastP.emp_id + ')' : lastP.emp_id) : '';
      pr.via = 'memory'; pr.inferred = true;
    }
  }

  const byPerson = {};
  const add = (key, emp, pc, from) => {
    if (!byPerson[key]) byPerson[key] = { emp_id: emp || '', name: names[emp] || '', pc: pc || '', from: from || '', sessions: 0, conns: 0, procs: 0 };
    return byPerson[key];
  };
  for (const s of sessions) add(s.emp_id || s.from || 'unknown', s.emp_id, s.pc, s.from).sessions += 1;
  for (const c of conns) add(c.emp_id || c.from || 'unknown', c.emp_id, c.pc, c.from).conns += 1;
  for (const pr of (usage.procs || [])) add(pr.emp_id || pr.tty || 'unknown', pr.emp_id, pr.pc, '').procs += 1;
  usage.persons = Object.values(byPerson).sort((a, b) => (b.procs * 2 + b.sessions + b.conns) - (a.procs * 2 + a.sessions + a.conns));
  return usage;
}

// ---------- 判定（busy = 有业务进程；login_idle = 只登录没跑东西；free = 没人没进程）----------
// 系统噪音 / 交互工具（都不算"在用"）：内核线程、systemd 全家、sshd、shell 壳、编辑器、分页器、复用器
const SYS_PROC_RE = new RegExp([
  '^\\[',                                  // 内核线程
  '^/sbin/init(\\s|$)', '^/lib/systemd/', '^/usr/lib/systemd/', '^/usr/libexec/',
  'systemd-journald', 'systemd --user', 'systemd-networkd',
  'dbus-daemon', 'pipewire', 'rtkit-daemon', 'sshd', 'agetty', 'getty',
  'NetworkManager', 'wpa_supplicant', 'ModemManager', 'polkitd', 'udisksd',
  'upowerd', 'snapd', 'rsyslogd', 'cron', 'unattended', 'containerd', 'dockerd',
  'accounts-daemon', 'avahi-daemon', 'irqbalance', 'packagekitd', 'bluetoothd',
  'libvirtd', 'virtlogd', 'virtqemud', 'virtlockd', 'networkd-dispatcher', 'dnsmasq',
  'chronyd', 'smartd', 'multipathd', 'haveged', 'switcheroo-control',
  '^/bin/login', 'tmux: server', 'screen$',
  '^ps -eo', '^bash -s$', '^tr ', '^awk ', '^sh -c',
  // 一次性诊断/查看类命令（ps -aux / top / free / cat / tail / grep / ss …）：看一眼不算"在用"
  '^(ps|pstree|top|htop|free|df|du|ls|ll|cat|less|more|tail|head|grep|egrep|fgrep|rg|awk|sed|wc|sort|uniq|tee|find|stat|file|lsof|ss|netstat|ip|ifconfig|route|arp|ping|traceroute|dmesg|uptime|w|who|whoami|id|hostname|date|uname|mount|umount|lsblk|lscpu|lspci|lsusb|nproc|vmstat|iostat|mpstat|pidstat|journalctl|systemctl|service|sudo|nvidia-smi|brsmi|watch|xargs|pgrep|pkill|kill|sleep|while|for|tmux|screen|man|vi|vim|nano|emacs|curl|wget|scp|rsync|tar|zip|unzip|ssh|git)(\\s|$)',
  '^\\(sd-pam\\)',
  '^(vi|vim|nvim|nano|emacs|less|more|top|htop|man|tmux|screen)( |$)',  // 交互式工具
].join('|'));

function isBusinessProcess(p) {
  const args = String(p.args || '').trim();
  if (!args) return false;
  if (/^-?(ba|z|da)?sh$/.test(args)) return false;         // 登录 shell 壳
  if (/^\/bin\/(ba)?sh$/.test(args)) return false;
  if (SYS_PROC_RE.test(args)) return false;
  return true;   // root 也保留：sudo 跑的测试（如 pdl_main.py / gpu_debugger）要算在用
}

function classify(r) {
  const out = {
    ok: !!r.ok,
    state: 'unknown',       // busy | login_idle | free | unknown
    sessions: [],
    procs: [],
    users: [],
    loadavg: r.loadavg || '',
    gpu: r.gpu || { tool: 'none' },
    error: r.error || '',
    sampled_at: r.ts || '',
    elapsed_sec: r.elapsedSec || 0,
    host: r.host || '',
    auth: r.auth || '',
    ssh_peers: r.ssh_peers || [],
    ssh_foreign_children: r.ssh_foreign_children || 0,
    last_logins: r.last_logins || [],
  };
  const sessions = (r.sessions || []).filter(s => /^(pts|tty)/.test(String(s.tty || '')));
  out.sessions = sessions.map(s => ({ user: s.user, tty: s.tty, from: s.from, idle_min: s.idle_min, login: s.login }));
  if (!r.ok) return out;
  // top 40 里挑业务进程；按 CPU 排序已在采集端做过
  let biz = (r.procs || []).filter(isBusinessProcess);
  const userProcs = biz.slice(0, 8);
  out.procs = userProcs.map(p => ({ user: p.user, pid: p.pid, pcpu: p.pcpu, etimes: p.etimes, tty: p.tty || '?', args: p.args, sshd_child: p.sshd_child || 0, foreign_ssh: !!p.foreign_ssh }));
  const users = new Set();
  sessions.forEach(s => s.user && users.add(s.user));
  userProcs.forEach(p => p.user && users.add(p.user));
  out.users = Array.from(users);
  if (userProcs.length) out.state = 'busy';
  else if (sessions.length) out.state = 'login_idle';
  else out.state = 'free';
  return out;
}

// 看板轮询用：默认只盯 BU10（env USAGE_WATCH_PLATFORMS，逗号分隔）
function watchIds() {
  // 需要盯的平台清单由部署方通过 env 提供（逗号分隔的平台 id），仓库里留占位
  const raw = process.env.USAGE_WATCH_PLATFORMS || '';
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

// 简单内存缓存（避免看板每次刷新都 SSH）
const usageCache = new Map(); // platform_id -> {ts, data}
const CACHE_TTL_MS = Number(process.env.USAGE_CACHE_TTL_MS || 45000);
// 采集失败（unknown）后的重试间隔：默认 15 分钟后再采（避免看板/定时任务对挂掉的机器反复超时）
const FAIL_RETRY_MIN = Number(process.env.USAGE_FAIL_RETRY_MIN || 15);
const FAIL_RETRY_MS = FAIL_RETRY_MIN * 60000;
function cacheTtl(data) {
  return (data && data.state === 'unknown') ? FAIL_RETRY_MS : CACHE_TTL_MS;
}
function decorateRetry(usage, baseTs) {
  usage.fail_retry_min = FAIL_RETRY_MIN;
  if (usage.state === 'unknown') {
    const t = (baseTs || Date.now()) + FAIL_RETRY_MS;
    usage.next_retry_at = fmtLocalDT(t);
    usage.retry_in_sec = Math.max(0, Math.ceil((t - Date.now()) / 1000));
  } else {
    usage.next_retry_at = '';
    usage.retry_in_sec = 0;
  }
  return usage;
}

// ---------- 空闲计时 + 自动释放（默认 30 分钟）----------
const IDLE_MINUTES = Number(process.env.USAGE_IDLE_MINUTES || 30);
const IDLE_MS = IDLE_MINUTES * 60 * 1000;
const RELEASE_REASON = `平台空闲半小时无人使用释放`;
const idleSince = new Map(); // platform_id -> ms(本轮"没人使用"的起点，含被 unknown 暂停后顺延的起点)
const unknownSince = new Map(); // platform_id -> ms(进入 unknown 的时间，用于暂停而不是清零空闲计时)
// 空闲计时落盘：服务重启（发版 / pm2 restart）不重置计时
const IDLE_STATE_FILE = process.env.USAGE_IDLE_STATE_FILE || path.join(__dirname, '..', 'data', 'usage_idle_state.json');
try {
  const j = JSON.parse(fs.readFileSync(IDLE_STATE_FILE, 'utf8') || '{}');
  const idleObj = (j && j.idle_since) ? j.idle_since : j;   // 兼容旧格式（扁平 map）
  Object.keys(idleObj || {}).forEach(k => { if (Number(idleObj[k])) idleSince.set(k, Number(idleObj[k])); });
  Object.keys((j && j.unknown_since) || {}).forEach(k => { if (Number(j.unknown_since[k])) unknownSince.set(k, Number(j.unknown_since[k])); });
  if (idleSince.size) console.log('[usage-idle] 恢复空闲计时 ' + Array.from(idleSince.entries()).map(([k, v]) => k + '=' + fmtLocalDT(v)).join(', '));
} catch (e) { /* 首次运行 */ }
function saveIdleState() {
  try {
    fs.writeFileSync(IDLE_STATE_FILE, JSON.stringify({
      idle_since: Object.fromEntries(idleSince),
      unknown_since: Object.fromEntries(unknownSince),
    }, null, 1));
  } catch (e) {}
}

// 空闲计时状态机：
//   busy    → 真在用：清零计时
//   unknown → 采不到（超时/凭据失效）：**暂停**，不清零（重启/刷新/网络抖动不会让倒计时归零）；恢复后把暂停时长顺延掉
//   free / login_idle → 没人用：开始 / 继续计时
function updateIdleClock(platformId, state, why) {
  const now = Date.now();
  if (state === 'busy' || state === 'jtag') {
    if (idleSince.has(platformId)) {
      const mins = Math.floor((now - idleSince.get(platformId)) / 60000);
      console.log(`[usage-idle] ${platformId} 清零（state=${state}${why ? ' ' + why : ''}，原已空闲 ${mins} 分钟）`);
      idleSince.delete(platformId);
    }
    if (unknownSince.delete(platformId)) { /* 无 */ }
    saveIdleState();
    return null;
  }
  if (state === 'unknown') {
    if (idleSince.has(platformId) && !unknownSince.has(platformId)) {
      unknownSince.set(platformId, now);
      console.log(`[usage-idle] ${platformId} 计时暂停（state=unknown${why ? ' ' + why : ''}，当前已空闲 ${Math.floor((now - idleSince.get(platformId)) / 60000)} 分钟）`);
      saveIdleState();
    }
    return null;   // 采不到时不给前端倒计时（页面显示"采集失败 + 下次重试"）
  }
  // idle-ish：如果之前在 unknown 暂停，把暂停时长顺延（不计入/也不清零）
  if (unknownSince.has(platformId)) {
    const paused = now - unknownSince.get(platformId);
    if (idleSince.has(platformId)) idleSince.set(platformId, idleSince.get(platformId) + paused);
    unknownSince.delete(platformId);
    console.log(`[usage-idle] ${platformId} 计时恢复（unknown 暂停 ${Math.round(paused / 1000)}s 已顺延）`);
    saveIdleState();
  }
  if (!idleSince.has(platformId)) {
    idleSince.set(platformId, now);
    saveIdleState();
    console.log(`[usage-idle] ${platformId} 开始空闲计时`);
  }
  return now - idleSince.get(platformId);
}

// 把空闲计时字段写到 usage 上（统一出口：/watch、定时扫描、单台 probe 共用）
function applyIdleFields(usage) {
  if (usage.exempt) {
    // 专用平台：清掉空闲计时，不给倒计时/不参与回收
    updateIdleClock(usage.platform_id, 'busy', 'tag-exempt');
    usage.idle_since = ''; usage.idle_minutes = 0; usage.idle_threshold_min = IDLE_MINUTES;
    usage.will_reclaim_at = ''; usage.idle_paused = false;
    return usage;
  }
  const idleMs = updateIdleClock(usage.platform_id, usage.state, usage.source || 'probe');
  usage.idle_since = idleMs == null ? '' : fmtLocalDT(idleSince.get(usage.platform_id));
  usage.idle_minutes = idleMs == null ? 0 : Math.floor(idleMs / 60000);
  usage.idle_threshold_min = IDLE_MINUTES;
  usage.will_reclaim_at = idleMs == null ? '' : fmtLocalDT(idleSince.get(usage.platform_id) + IDLE_MS);
  usage.idle_paused = usage.state === 'unknown' && idleSince.has(usage.platform_id);
  return usage;
}

function fmtLocalDT(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 当前活跃预约上的 JTAG 占用标记（未过期才返回）
function activeJtagUntil(db, platformId) {
  try {
    const r = db.prepare("SELECT MAX(jtag_until) AS t FROM reservations WHERE platform_id=? AND status='active' AND jtag_until IS NOT NULL AND jtag_until > datetime('now','localtime')").get(platformId);
    return (r && r.t) ? String(r.t) : '';
  } catch (e) { return ''; }
}
// { until, box, ip } —— 未过期才返回，否则 null
function activeJtagInfo(db, platformId) {
  const until = activeJtagUntil(db, platformId);
  if (!until) return null;
  let box = '', ip = '';
  try {
    const r = db.prepare("SELECT jtag_box, jtag_ip FROM reservations WHERE platform_id=? AND status='active' AND jtag_until=? ORDER BY id DESC LIMIT 1").get(platformId, until);
    if (r) { box = r.jtag_box || ''; ip = r.jtag_ip || ''; }
  } catch (e) {}
  return { until, box, ip };
}
function applyJtagOverlay(db, usage) {
  const jt = db ? activeJtagInfo(db, usage.platform_id) : null;
  if (jt) { usage.state = 'jtag'; usage.jtag_until = jt.until; usage.jtag_box = jt.box; usage.jtag_ip = jt.ip; }
  return usage;
}

function platformTags(p) {
  const cfg = safeJSON((p && (p.config_json || (p.config && JSON.stringify(p.config)))) || '{}');
  const t = cfg && Array.isArray(cfg.tags) ? cfg.tags : [];
  return t.map(x => String(x || '').trim()).filter(Boolean);
}

async function finalizeUsage(p, raw, db) {
  const usage = await enrichPersons(Object.assign({ platform_id: p.id, label: p.label, project: p.project, platform_status: p.status }, classify(raw)));
  // 专用 tag：有 tag 的平台排除在空闲计时/自动回收规则之外
  const tags = p ? platformTags(p) : [];
  if (tags.length) { usage.exempt = true; usage.tags = tags; }
  if (db) applyJtagOverlay(db, usage);
  applyIdleFields(usage);
  decorateRetry(usage);
  return usage;
}

async function probeAndClassify(db, p) {
  const raw = await probePlatform(db, p);
  return finalizeUsage(p, raw, db);
}

// 空闲超阈值 → 释放平台：复用 completeReservation（置预约 completed + 平台 idle / 有排队则接替 + platform_logs）
function reclaimIfIdle(db, usage) {
  if (usage.exempt) return null;   // 专用 tag 平台：永不自动回收
  if (usage.state === 'busy' || usage.state === 'unknown' || usage.state === 'jtag') return null;
  // 再查一次库（缓存可能是旧的，刚打的 JTAG 标记不能漏）
  if (activeJtagUntil(db, usage.platform_id)) return null;
  const idleMs = idleSince.has(usage.platform_id) ? (Date.now() - idleSince.get(usage.platform_id)) : 0;
  if (idleMs < IDLE_MS) return null;
  const actives = db.prepare("SELECT * FROM reservations WHERE platform_id=? AND status='active'").all(usage.platform_id);
  if (!actives.length) {
    // 没有活跃预约但平台还是 in_use（脏状态）：直接归位
    db.prepare("UPDATE platforms SET status='idle', updated_at=datetime('now','localtime') WHERE id=? AND status='in_use'").run(usage.platform_id);
    idleSince.delete(usage.platform_id); unknownSince.delete(usage.platform_id);
    saveIdleState();
    return { platform_id: usage.platform_id, released: 0, note: 'no active reservation, platform set idle' };
  }
  const mins = Math.floor(idleMs / 60000);
  let lastReservation = null;
  for (const r of actives) {
    completeReservation(db, r, `AutoReclaimed 空闲 ${mins} 分钟无人使用自动释放`, RELEASE_REASON);
    lastReservation = r;
  }
  db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?, 'usage_reclaim', ?, ?)")
    .run(usage.platform_id, lastReservation.team_id, `${RELEASE_REASON}（空闲 ${mins} 分钟，释放人：${(usage.persons || []).map(x => x.name || x.emp_id || x.from).join(', ') || '无登录'}）`);
  idleSince.delete(usage.platform_id); unknownSince.delete(usage.platform_id);
  saveIdleState();
  console.log(`[usage-reclaim] ${usage.platform_id} idle ${mins}min → released (${actives.length} reservation)`);
  return { platform_id: usage.platform_id, released: actives.length, minutes: mins };
}

// 定时任务入口：探被盯平台 → 计时 → 到点释放
let _scanBusy = false;
async function scanAndReclaim() {
  if (String(process.env.USAGE_RECLAIM_ENABLED || '1') === '0') return { skipped: 'disabled' };
  if (_scanBusy) return { skipped: 'busy' };
  _scanBusy = true;
  try {
    const db = getDB();
    const out = { scanned: [], reclaimed: [] };
    for (const id of watchIds()) {
      const p = db.prepare('SELECT * FROM platforms WHERE id=?').get(id);
      if (!p) continue;
      if (p.status !== 'in_use') { idleSince.delete(id); unknownSince.delete(id); saveIdleState(); continue; }
      // 上次采集失败且还没到 15 分钟重试点 → 跳过，不重复 SSH
      const prev = usageCache.get(id);
      if (prev && prev.data && prev.data.state === 'unknown' && Date.now() - prev.ts < FAIL_RETRY_MS) {
        out.scanned.push({ id, state: 'unknown', skipped: 'fail-backoff' });
        continue;
      }
      const usage = await probeAndClassify(db, p);
      usageCache.set(id, { ts: Date.now(), data: usage });
      out.scanned.push({ id, state: usage.state, idle_minutes: usage.idle_minutes });
      const rcl = reclaimIfIdle(db, usage);
      if (rcl) out.reclaimed.push(rcl);
    }
    return out;
  } finally {
    _scanBusy = false;
  }
}

// GET /api/usage/watch?project=X —— 看板展示用：返回被盯平台的实时使用状态
router.get('/watch', async (req, res) => {
  res.set(NO_STORE);
  try {
    const db = getDB();
    const ids = watchIds();
    const project = req.query.project ? String(req.query.project) : '';
    const items = {};
    const todo = [];
    for (const id of ids) {
      const p = db.prepare('SELECT * FROM platforms WHERE id=?').get(id);
      if (!p) continue;
      if (project && (p.project || '') !== project) continue;
      // 平台已释放/空闲（非 in_use）时不再展示使用状态，也不必再去 SSH
      if (p.status !== 'in_use') { usageCache.delete(id); idleSince.delete(id); unknownSince.delete(id); saveIdleState(); continue; }
      const hit = usageCache.get(id);
      if (hit && Date.now() - hit.ts < cacheTtl(hit.data)) {
        // 失败项在 15 分钟退避期内：直接回缓存，并按当前时间刷新倒计时
        if (hit.data && hit.data.state === 'unknown') decorateRetry(hit.data, hit.ts);
        items[id] = hit.data; continue;
      }
      todo.push(p);
    }
    // 需要现采的平台并行跑（4 并发），避免某台挂掉/超时把整个看板拖到几十秒
    if (todo.length) {
      const probed = await mapLimit(todo, 4, (p) => probeAndClassify(db, p).then(d => ({ id: p.id, data: d })));
      for (const { id, data } of probed) {
        usageCache.set(id, { ts: Date.now(), data });
        items[id] = data;
      }
    }
    // JTAG 覆盖：每项按库里最新标记刷新（不用等 45s 缓存过期 / 也不用重跑 SSH）
    Object.keys(items).forEach(id => {
      const u = items[id];
      if (!u) return;
      const jti = activeJtagInfo(db, id);
      const jt = jti ? jti.until : '';
      if (jt) {
        u.state = 'jtag'; u.jtag_until = jt; u.jtag_box = jti.box; u.jtag_ip = jti.ip;
        u.idle_since = ''; u.idle_minutes = 0; u.will_reclaim_at = ''; u.idle_paused = false;
        updateIdleClock(id, 'jtag', 'jtag-flag');
      } else if (u.state === 'jtag') {
        delete u.jtag_until; delete u.jtag_box; delete u.jtag_ip;
        // 标记已过期/已结束：按原采样结果重算一次空闲状态
        u.state = u.ok ? (u.procs && u.procs.length ? 'busy' : ((u.sessions || []).length ? 'login_idle' : 'free')) : 'unknown';
        applyIdleFields(u);
      }
    });
    res.json({ ok: true, count: Object.keys(items).length, items, cached_ttl_ms: CACHE_TTL_MS, fail_retry_min: FAIL_RETRY_MIN, idle_threshold_min: IDLE_MINUTES });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/usage/probe/:id  —— 采样单个平台（只读）
router.post('/probe/:id', async (req, res) => {
  res.set(NO_STORE);
  const db = getDB();
  const p = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: '平台不存在: ' + req.params.id });
  const r = await probePlatform(db, p);
  const usage = await finalizeUsage(p, r, db);
  // 手动单台采样同时刷新缓存（相当于立刻重试，跳过 15 分钟退避）
  usageCache.set(p.id, { ts: Date.now(), data: usage });
  res.json({ ok: !!r.ok, result: r, usage, probed_at: new Date().toISOString() });
});

// POST /api/usage/probe-all —— 采样当前所有 in_use 平台（只读），body: {limit?: 并发数, ids?: [平台id]}
router.post('/probe-all', async (req, res) => {
  res.set(NO_STORE);
  const db = getDB();
  let rows;
  const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
  if (ids && ids.length) {
    const q = ids.map(() => '?').join(',');
    rows = db.prepare(`SELECT * FROM platforms WHERE id IN (${q}) ORDER BY id`).all(...ids);
  } else {
    rows = db.prepare("SELECT * FROM platforms WHERE status='in_use' ORDER BY project, id").all();
  }
  const limit = Math.min(Math.max(Number(req.body && req.body.limit) || 4, 1), 8);
  const results = await mapLimit(rows, limit, (p) => probePlatform(db, p));
  res.json({
    ok: true,
    count: results.length,
    ok_count: results.filter(r => r.ok).length,
    probed_at: new Date().toISOString(),
    results
  });
});

// POST /api/usage/deploy-key/:id —— 给平台下发监控专用公钥（先用平台密码登录一次，之后探针只靠密钥）
router.post('/deploy-key/:id', async (req, res) => {
  res.set(NO_STORE);
  try {
    const db = getDB();
    const p = db.prepare('SELECT * FROM platforms WHERE id=?').get(req.params.id);
    if (!p) return res.status(404).json({ ok: false, error: '平台不存在: ' + req.params.id });
    const cfg = safeJSON(p.config_json);
    const host = String(cfg.ip || '').trim();
    const username = String(cfg.os_user || '').trim() || 'br288';
    const password = String(cfg.os_pass || '');
    const publicKey = usagePublicKey();
    const keyFile = usageKeyFile();
    if (!host) return res.status(400).json({ ok: false, error: '该平台未配置 OS IP' });
    if (!publicKey) return res.status(400).json({ ok: false, error: '服务器未找到监控公钥: ' + keyFile + '.pub' });
    if (!fs.existsSync(keyFile)) return res.status(400).json({ ok: false, error: '服务器未找到监控私钥: ' + keyFile });
    const r = await runDeployKey({ host, port: 22, username, password, publicKey, keyFile, fromIp: usageKeyFromIp(), timeoutSec: 15 }, 45000);
    if (r && r.ok) {
      db.prepare("INSERT INTO platform_logs (platform_id, action, detail) VALUES (?, 'usage_key_deploy', ?)")
        .run(p.id, `监控公钥已下发(added=${!!r.added}, from=${usageKeyFromIp()})`);
    }
    res.json({ ok: !!(r && r.ok), result: r, platform_id: p.id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/usage/jtag/:id —— 标记「JTAG 占用中」（JTAG 跑 pattern 时 Ubuntu 无业务进程，靠人工声明兜底）
// body: { minutes?: 默认 240（4 小时）, stop?: true 结束标记 }
router.post('/jtag/:id', async (req, res) => {
  res.set(NO_STORE);
  try {
    const db = getDB();
    const id = req.params.id;
    const p = db.prepare('SELECT * FROM platforms WHERE id=?').get(id);
    if (!p) return res.status(404).json({ ok: false, error: '平台不存在: ' + id });
    const actives = db.prepare("SELECT * FROM reservations WHERE platform_id=? AND status='active'").all(id);
    if (!actives.length) return res.status(400).json({ ok: false, error: '该平台当前没有活跃预约，无需标记 JTAG' });
    const stop = !!(req.body && req.body.stop);
    const box = String((req.body && req.body.box) || '').trim().slice(0, 64);
    const boxIp = String((req.body && req.body.box_ip) || '').trim().slice(0, 64);
    if (stop) {
      db.prepare("UPDATE reservations SET jtag_until=NULL, jtag_box='', jtag_ip='' WHERE platform_id=? AND status='active'").run(id);
      db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?, 'usage_jtag', ?, ?)")
        .run(id, actives[0].team_id, 'JTAG 占用标记已结束（手动）');
      idleSince.delete(id); unknownSince.delete(id); saveIdleState();
      return res.json({ ok: true, jtag: false, platform_id: id });
    }
    const minutes = Math.min(Math.max(Number((req.body && req.body.minutes) || 240), 1), 720);
    // 已占用时按「在当前到期时间上顺延」算（延长），未占用时从 now 起算；总时长上限 now+24h
    const curRow = db.prepare("SELECT MAX(jtag_until) AS t FROM reservations WHERE platform_id=? AND status='active'").get(id);
    const curMs = (curRow && curRow.t) ? Date.parse(String(curRow.t).replace(' ', 'T')) : 0;
    const baseMs = curMs > Date.now() ? curMs : Date.now();
    const untilMs = Math.min(baseMs + minutes * 60000, Date.now() + 24 * 3600 * 1000);
    const until = fmtLocalDT(untilMs);
    if (box || boxIp) {
      db.prepare("UPDATE reservations SET jtag_until=?, jtag_box=?, jtag_ip=? WHERE platform_id=? AND status='active'").run(until, box, boxIp, id);
    } else {
      db.prepare("UPDATE reservations SET jtag_until=? WHERE platform_id=? AND status='active'").run(until, id);
    }
    db.prepare("INSERT INTO platform_logs (platform_id, action, team_id, detail) VALUES (?, 'usage_jtag', ?, ?)")
      .run(id, actives[0].team_id, `JTAG 占用标记 ${minutes} 分钟（至 ${until}${box || boxIp ? '，JTAG 盒 ' + (box || boxIp) + (boxIp ? ' / ' + boxIp : '') : ''}，期间不计空闲、不自动释放）`);
    // 缓存同步 + 空闲计时清零
    const hit = usageCache.get(id);
    if (hit && hit.data) {
      hit.data.state = 'jtag'; hit.data.jtag_until = until;
      if (box) hit.data.jtag_box = box;
      if (boxIp) hit.data.jtag_ip = boxIp;
      hit.data.idle_since = ''; hit.data.idle_minutes = 0; hit.data.will_reclaim_at = '';
    }
    idleSince.delete(id); unknownSince.delete(id); saveIdleState();
    console.log(`[usage-jtag] ${id} JTAG 占用至 ${until}（${minutes} 分钟）`);
    res.json({ ok: true, jtag: true, jtag_until: until, minutes, jtag_box: box, jtag_ip: boxIp, platform_id: id });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/usage/jtag-boxes —— 可选的 JTAG 盒清单（从 platforms.config_json 的 jtag_box/jtag_ip 去重）
router.get('/jtag-boxes', async (req, res) => {
  res.set(NO_STORE);
  try {
    const db = getDB();
    const rows = db.prepare('SELECT id, label, project, config_json FROM platforms ORDER BY id').all();
    const map = {};
    for (const r of rows) {
      const c = safeJSON(r.config_json);
      const box = String(c.jtag_box || '').trim();
      const ip = String(c.jtag_ip || '').trim();
      if (!box && !ip) continue;
      const key = ip || box;
      if (!map[key]) map[key] = { box, ip, platforms: [] };
      if (!map[key].box && box) map[key].box = box;
      map[key].platforms.push(r.label || r.id);
    }
    const list = Object.values(map).sort((a, b) => {
      const na = parseInt((a.ip || '').split('.').pop(), 10) || 9999, nb = parseInt((b.ip || '').split('.').pop(), 10) || 9999;
      return na - nb;
    });
    res.json({ ok: true, count: list.length, boxes: list });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /api/usage/reclaim-now —— 手动触发一次扫描（复盘/验证用）
router.post('/reclaim-now', async (req, res) => {
  res.set(NO_STORE);
  try { res.json(Object.assign({ ok: true }, await scanAndReclaim())); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

module.exports = router;
module.exports.classify = classify;            // 供离线单测/回归用
module.exports.scanAndReclaim = scanAndReclaim; // index.js 定时器调用
module.exports.IDLE_MINUTES = IDLE_MINUTES;
module.exports.updateIdleClock = updateIdleClock;   // 供离线单测（配合 USAGE_IDLE_STATE_FILE 指到临时文件）
