const express = require('express');
const cors = require('cors');
const path = require('path');

const { getDB } = require('./models/database');

const stagesRouter = require('./routes/stages');
const teamsRouter = require('./routes/teams');
const platformsRouter = require('./routes/platforms');
const reservationsRouter = require('./routes/reservations');
const { sweepExpiredReservations } = reservationsRouter;
const dashboardRouter = require('./routes/dashboard');

const chipsRouter = require('./routes/chips');
const usersRouter = require('./routes/users');
const projectsRouter = require('./routes/projects');
const usageRouter = require('./routes/usage');

const app = express();
const PORT = process.env.PORT || 3002;

// 强制浏览器不再缓存 HTML：前端改动后能立刻拿到最新 index.html -> 最新 hashed bundle，
// 避免一直加载到旧 bundle（如 BMC IP 链接 http:// 的旧版）而看不到新代码。
const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0'
};

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', '..', 'client', 'dist'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.set(NO_CACHE_HEADERS);
    }
  }
}));

// API routes
app.use('/api/stages', stagesRouter);
app.use('/api/teams', teamsRouter);
app.use('/api/platforms', platformsRouter);
app.use('/api/reservations', reservationsRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api/chips', chipsRouter);
app.use('/api/users', usersRouter);
app.use('/api/projects', projectsRouter);
app.use('/api/usage', usageRouter);

// 运行时配置（部署方 env 注入的少量白名单/开关；不含任何凭据）
app.get('/api/config', (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.json({
    nonAdminVisibleProjects: String(process.env.NON_ADMIN_VISIBLE_PROJECTS || '').split(',').map(s => s.trim()).filter(Boolean),
    usageWatchPlatforms: String(process.env.USAGE_WATCH_PLATFORMS || '').split(',').map(s => s.trim()).filter(Boolean),
    usageIdleMinutes: Number(process.env.USAGE_IDLE_MINUTES || 30)
  });
});

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// MobaXterm ssh:// 一键注册脚本下载
app.get('/api/ssh-mobaxterm-setup.bat', (req, res) => {
  res.download(path.join(__dirname, 'ssh-mobaxterm-setup.bat'), 'ssh-mobaxterm-setup.bat');
});

// SPA fallback
app.get('*', (req, res) => {
  res.set(NO_CACHE_HEADERS);
  res.sendFile(path.join(__dirname, '..', '..', 'client', 'dist', 'index.html'));
});

// 初始化数据库
getDB();

// —— 按小时预约：到期自动释放 ——
// 启动时先扫描一次（捕获服务停机期间已到期的预约），随后每 30 秒扫描一次。
sweepExpiredReservations();
setInterval(() => {
  try { sweepExpiredReservations(); }
  catch (e) { console.error('[auto-release] sweep error:', e.message); }
}, 30 * 1000);

// —— 平台真实使用状态：SSH 探针 + 空闲超 30 分钟自动释放（只扫 USAGE_WATCH_PLATFORMS 里的平台）——
const USAGE_SCAN_MS = Number(process.env.USAGE_SCAN_MS || 120 * 1000);
setTimeout(() => { usageRouter.scanAndReclaim().catch(e => console.error('[usage-reclaim] error:', e.message)); }, 15000);
setInterval(() => {
  usageRouter.scanAndReclaim()
    .then(r => { if (r && r.reclaimed && r.reclaimed.length) console.log('[usage-reclaim]', JSON.stringify(r.reclaimed)); })
    .catch(e => console.error('[usage-reclaim] error:', e.message));
}, USAGE_SCAN_MS);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] Hardware Reservation Platform running on http://0.0.0.0:${PORT}`);
  console.log(`[Server] API: http://localhost:${PORT}/api/health`);
});