# 硬件资源管理平台 (Hardware Reservation Platform)

## 版本历史

### v1.5.0 — 平台真实使用状态监控 + 空闲自动释放 + JTAG 占用标记 + 专用平台 tag (2026-12-30)

#### 新功能

**① 平台真实使用状态监控（SSH 探针）**
- `GET /api/usage/watch?project=`：对 `USAGE_WATCH_PLATFORMS` 指定的平台并发 SSH 采样（默认 4 路并发、45s 内存缓存），返回每台的状态 / 使用人 / 业务进程 / 空闲计时
- 探针脚本 `server/src/utils/usage_probe.py`（paramiko，Node spawn + stdin/stdout JSON）：采集 `who -u` 交互会话、`ps -eo user,pid,ppid,pcpu,pmem,etimes,time,tty,args` 进程树、`/proc/loadavg`、GPU 利用率（`brsmi` / `nvidia-smi`）、`ss` 22 端口对端、`last -F`，单次 SSH 输出一个 JSON
- 四态：`busy`（有业务进程）/ `login_idle`（只登录没跑东西）/ `free`（无人无进程）/ `unknown`（采不到）
- 判定为**黑名单制**：内核线程、systemd 家族、sshd、cron、桌面/编辑器（vim/less/top/tmux…）、一次性诊断命令（ps/top/ls/cat/grep/df/ifconfig/…）算噪声，其余非系统进程即业务进程；`login_idle` 只作辅助，不把“登录没干活”当使用中
- 使用人反推：登录来源 IP → PTR 主机名 → 正则提取工号 → JIRA `user/picker` 取 displayName（PTR 缓存 10min、姓名缓存 12h；JIRA 凭据从环境变量或 `~/skills/.env` 读）；进程归属优先级：tty 会话 → 非交互 SSH 对端（`ss` 唯一 peer）→ 进程启动前最后登录会话 → 唯一登录人 / 最近登录记录 / 记忆兜底（推断类带 `[推测:…]` 标注）
- 采集失败 **15 分钟退避**（`USAGE_FAIL_RETRY_MIN`）：期间不再 SSH、`/watch` 回缓存并给 `next_retry_at`；手动 `POST /api/usage/probe/:id` 可立即重试
- 看板平台卡片：状态圆点+会话数 / 使用人 / 业务进程（`进程名[使用人]`）/ 空闲计时（本地 15s tick，`空闲 N/30 分钟 · 剩 M 分钟（HH:MM:SS 释放）`）；明细看 tooltip（采集耗时、认证方式、会话列表、进程列表含归属依据）

**② 空闲超 30 分钟自动释放**
- 定时扫描（`USAGE_SCAN_MS`，默认 120s）+ 启动 15s 后首跑；连续 `USAGE_IDLE_MINUTES`（默认 30）分钟 `free/login_idle` → 自动完成活跃预约（复用 `completeReservation`，含排队接替与 `platform_logs`），释放原因写入 `reservations.release_reason`
- 空闲计时**落盘**（`server/src/data/usage_idle_state.json`）→ 服务重启不重置；`unknown` 期间**暂停**不清零（恢复后顺延）；`busy/jtag` 清零；变化都有 `[usage-idle]` 日志
- `USAGE_RECLAIM_ENABLED=0` 可关闭；`POST /api/usage/reclaim-now` 手动跑一次

**③ 监控专用 SSH 密钥下发**
- `POST /api/usage/deploy-key/:id`：用平台登记密码登录一次 → 备份 `~/.ssh/authorized_keys` → 幂等追加一行带限制的监控公钥（`from="<server-ip>",no-pty,no-agent-forwarding,no-port-forwarding,no-X11-forwarding`）→ 立即用私钥验证
- 探针认证顺序：密钥（`HW_USAGE_SSH_KEY`，默认 `~/.ssh/id_ed25519_hwusage`）→ 密码兜底 → 都失败才算 `unknown`；平台改密码不影响监控

**④ JTAG 占用标记（JTAG 跑 pattern 时主机侧没有业务进程）**
- `POST /api/usage/jtag/:id { minutes?, stop?, box?, box_ip? }`：把当前活跃预约标成「JTAG 占用」，期间不计空闲、不自动释放；已有未过期标记时 `minutes` 按**顺延**算（总上限 now+24h）
- `GET /api/usage/jtag-boxes`：从平台配置汇总可选 JTAG 盒清单
- 看板卡片：状态紫色「JTAG 占用」+「JTAG 占用至 HH:MM · 盒 xxx」；一行控件 = JTAG 盒下拉（默认该平台登记的盒）+ 时长下拉（1/2/3/4/6/8/12h）+「🛠 JTAG 占用 / 延长」+「结束」

**⑤ 专用平台 tag（长期专用平台排除在回收规则之外）**
- 平台 `config_json.tags`（数组）；`PATCH /api/platforms/:id/tags {tags:[...]}`；看板卡片标题下显示 tag 徽标 +「🏷 打tag」入口
- 有 tag 的平台 `usage.exempt=true`：不计空闲、不参与自动回收，卡片固定显示「专用平台（tag）· 不参与空闲自动释放」

**⑥ 其它改进**
- 历史记录新增「释放原因」列，默认按释放时间倒序，可切「按预约时间」
- 平台支持 `oam` 类型；实验室位置白名单校验（历史值自动迁移）；OS IP 合并显示、看板显示 JTAG 编号/账号可点击复制
- 获取 ASIC ID：`POST /api/platforms/:id/fetch-asic`、`POST /api/platforms/fetch-asic-all`（批量并发、跳过维护中平台），平台列表新增「已更新」列
- 非 admin 项目白名单改走 env `NON_ADMIN_VISIBLE_PROJECTS`，由 `GET /api/config` 下发（仓库内不硬编码项目名）
- 新增 `GET /api/config`（运行时配置：白名单 / 监控平台清单 / 空闲阈值）

#### 新增环境变量

| 变量 | 说明 | 默认 |
|------|------|------|
| `USAGE_WATCH_PLATFORMS` | 需要监控的平台 id（逗号分隔） | 空（不监控） |
| `USAGE_IDLE_MINUTES` | 空闲多少分钟后自动释放 | `30` |
| `USAGE_SCAN_MS` | 定时扫描间隔(ms) | `120000` |
| `USAGE_RECLAIM_ENABLED` | `0` = 关闭自动回收 | `1` |
| `USAGE_FAIL_RETRY_MIN` | 采集失败退避重试(分钟) | `15` |
| `USAGE_CACHE_TTL_MS` | `/watch` 缓存 TTL(ms) | `45000` |
| `HW_USAGE_SSH_KEY` | 监控专用私钥路径 | `~/.ssh/id_ed25519_hwusage` |
| `HW_USAGE_KEY_FROM_IP` | 下发公钥时限制的来源 IP | 空 |
| `NON_ADMIN_VISIBLE_PROJECTS` | 非 admin 可见项目白名单 | 空 |
| `BR_DEBUG_REPO_URL` | 获取 ASIC ID 时使用的调试工具仓库 | 占位地址 |

#### 新增 API

- `GET /api/usage/watch?project=` — 平台实时使用状态（看板）
- `POST /api/usage/probe/:id` / `POST /api/usage/probe-all` — 单台 / 批量手动采样
- `POST /api/usage/deploy-key/:id` — 下发监控公钥
- `POST /api/usage/jtag/:id`、`GET /api/usage/jtag-boxes` — JTAG 占用标记 / 可选盒清单
- `POST /api/usage/reclaim-now` — 手动触发一次回收扫描
- `PATCH /api/platforms/:id/tags` — 设置平台 tag
- `GET /api/config` — 运行时配置

#### 升级说明

- 新增依赖：`python3` + `paramiko`（探针 / 下发公钥脚本）
- 建议用 `pm2 start ecosystem.config.js` 启动（`ecosystem.config.js` 会把 `~/skills/.env` 载入进程环境）；改 env 后 `pm2 restart hardware-reservation --update-env`
- DB 自动迁移（幂等）：`reservations` 新增 `release_reason` / `jtag_until` / `jtag_box` / `jtag_ip` 列

### v1.3.0 — 排队预约系统 + 按小时/长期预约 + 自动释放 (2026-10-27)

#### 新功能

**排队预约系统（核心新功能）**
- 平台**即将释放**（存在活跃预约且带到期时间）时，其他团队可提前**排队**预约该平台，释放后自动接替
- **一个平台同时仅允许一个团队排队**（`reservation_queue` 表 `UNIQUE(platform_id)` 数据库层保证）
- 排队时选择接替方式：**按小时接替**（1~24h，到期后继续自动释放/接替）或**长期接替**（不自动释放）
- **自动接替**：当前预约完成（手动释放或到期自动释放）时，若存在排队队首 → 自动创建新预约（状态 active）、平台保持 in_use、队列清空
- **admin 可取消任意排队**；普通团队只能取消自己团队的排队
- **同一团队可续排自己正在用的平台**（用于自动释放后延续使用）
- 排队入口在看板平台卡片：「排队」按钮（仅"即将释放"且无队的平台显示）、「排队中: 团队名 + 取消排队」

**预约方式二选一：按小时 / 长期**
- **按小时**（默认，时长 1~24h）：到期**自动释放**，到期后需重新预约；对话框实时预览「预计 YYYY-MM-DD HH:MM 自动释放」
- **长期**：不自动释放（需手动释放），但**理由必填**
- 后端校验：按小时预约最长 24 小时；长期预约理由为空 → 400

**到期自动释放（sweep 机制）**
- 后端每 30 秒扫描一次到期预约（`reserve_end_at` 非空且 ≤ 当前时间），自动置 completed、平台释放（有排队则接替）
- 服务启动时先扫一次（捕获停机期间已到期的预约）
- `reservations` 表新增 `reserve_end_at` 列（到期时间，NULL=长期）；DB 迁移幂等加列
- 看板活跃预约表显示「预约到期」列（黄字时间 / 「长期」）

#### 修复与改进

**总览看板**
- 平台卡片新增 **ASIC ID** 行（OS/BMC/JTAG 之下，取平台绑定芯片；未绑定显示「未绑定」）
- **「当前活跃预约」按当前项目过滤**——修复跨项目活跃预约泄漏到其他项目页面（/overview 后端未按项目过滤，前端补齐）
- **index.html 强制 no-store**——杜绝浏览器缓存旧 JS bundle 导致"看到旧版前端"（BMC https 修复后被旧缓存掩盖类的假 bug）

**芯片项目隔离**
- `chips` 表新增 `project` 列：未分配芯片按项目归属展示，修复"未分配芯片在每个项目页都显示（克隆必重复）"的历史问题
- 绑定平台的芯片 project 自动跟随平台（每次启动 migrate 同步）
- 平台编辑的 ASIC 下拉只列本项目的未分配芯片（不再跨项目泄漏）
- 新增/编辑/分配芯片表单均携带 currentProject

**默认项目回退**
- 芯片/DB 迁移的默认项目回退值统一走 `DEFAULT_PROJECT` 环境变量注入（占位 `DEFAULT-PROJECT`，运行时经 env 注入真实值）

#### 破坏性变更

- **删除 `Confluence_Page_Content.md`**（内网文档快照，公开仓不应包含；本地备份已留存）

#### 部署说明

- 后端 `server/src/*.js` 改动 → `pm2 restart hardware-reservation`
- 前端 `.vue` 改动 → `cd client && npm run build`（dist 每请求读盘，无需重启）
- DB 迁移（`reserve_end_at` 列 / `reservation_queue` 表 / `chips.project` 列）全部幂等，重启自动生效

---

### v1.2.0 — 总览看板 BMC IP https + 共享平台可预约 + 团队配色扩展 (2026-10-04)

#### 新功能

**总览看板拆 BU 平台 BMC IP 链接改 https**
- 平台 BMC IP 链接由 `http://` 改为 `https://`：BMC 仅监听 443(HTTPS) 不监听 80，`http://` 对只有 443 的 BMC（如 BU1/BU11/BU15）会超时打不开

**共享平台可预约**
- 平台**已有活跃预约(正被其他团队共享使用)** 即视为"有团队信息"，无需 day_allocations 即可预约 —— 修复"被共享使用但预分配已清空"的平台被误判"无团队信息"而无法预约
- 业务规则：一台 BU 允许 2~3 团队共享；仍保留对"in_use 但既无活跃预约也无预分配"脏状态的拦截
- 前端 `platformHasTeamInfo` 同步增加 `p.activeTeams` 判定

**团队配色扩展**
- TeamView `TEAM_COLOR_MAP` 增补 `npival(#4F46E5)` / `computelib(#0EA5E9)`

---

### v1.1.0 — 新建预约修复 + 团队分配重构 + Gantt 条状图 + 阶段联动 (2026-08-03)

#### 新功能

**新建预约对话框修复**
- 团队下拉框去除 `disabled`，admin 可手动选择任意团队
- 平台下拉框改为只显示当前项目的平台（`projectPlatforms`），避免预约到其他项目的同名平台
- 负责人字段自动跟随所选团队（从 `team.owners[0]` 获取），不再显示 admin 用户名
- 新建预约对话框打开时清空所有表单字段，避免残留

**团队分配页面 — 当前活跃 Gantt 条状图**
- 下栏「当前活跃」从简单的圆点标记改为 Gantt 条状图
- 每个活跃平台一行，彩色横条宽度 = 预约从 `started_at` 到当前的时间跨度
- 横条上显示团队名（颜色与预分配 TEAM_COLOR_MAP 统一）
- 独立 14 天时间轴，默认从最早活跃预约日期开始
- admin 可通过「编辑时间」修改时间窗（保存在 localStorage）
- 数据按当前项目过滤（`/api/platforms`）

**阶段规划 — 持续周级联更新**
- 「编辑阶段时间」弹窗中调整「持续(周)」时，当前阶段的结束周自动计算
- **级联更新后续所有阶段**：每个下游阶段的开始周 = 上一阶段结束周 + 1
- 各阶段 duration_weeks 保持不变，结束周按新开始周 + 持续自动重算
- 跨年（W40~W52 → W1~W9）自动处理

**统一团队色卡**
- Dashboard 平台卡片团队名、团队占用表团队名，全部统一使用 TeamView.vue 的 `TEAM_COLOR_MAP`
- 18 个团队的色彩在不同页面间保持一致

**API 路由加 Cache-Control**
- `platforms.js`、`reservations.js`、`dashboard.js` 关键 API 路由添加 `no-store` 缓存头

#### 移除
- **阶段规划页面**：移除「团队活动时间线」卡片（按天的日粒度团队活动展示）

#### 新增 API
- `GET /api/reservations/active-summary?project=<项目>` — 按项目过滤的活跃预约摘要，含平台/团队/颜色/时间信息，用于 Gantt 图

---

### v1.0.5 — 平台配置行内编辑 + 芯片绑定 + 项目切换 + 数据固化 (2026-07-31)

#### 新功能

**项目切换与管理**
- 登录后自动弹出项目选择卡片（多项目时必须选项目才能进入）
- 新建项目支持两种方式：从已有项目复制全部数据，或创建空白项目
- 顶栏项目选择器可随时切换项目，所有页面数据自动刷新
- 默认项目经 env DEFAULT_PROJECT 注入，所有 15 个平台数据已迁移

**平台列表行内编辑模式**
- 操作列新增「编辑」按钮（黄色），admin 点击后整行进入编辑模式
- **类型 / 实验室位置 / 主板** 变为下拉框/输入框，ASIC ID 改为从芯片数据下拉选择
- **OS 信息**：IP、OS、用户、密码 四字段可编辑
- **BMC 信息**：BMC IP、用户、密码 三字段可编辑
- **JTAG 信息**：Switch 切换器（已连接/未连接）+ JTAG 盒子 + JTAG IP
- 编辑完毕点「完成」一次性保存所有字段，点「取消」恢复修改前数据
- Domain Owner 全程只读，只能查看

**芯片绑定逻辑**
- 一颗芯片只能绑定一个平台（通过 `platform_id` 关联）
- 编辑平台时 ASIC ID 下拉展示已绑芯片 + 未绑定芯片，选择后点完成自动绑定
- 切换芯片时旧芯片自动解绑
- 非编辑模式下 ASIC ID 列只显示已绑定的芯片

**Dashboard BU 平台卡片精简**
- 卡片只显示 IP（蓝色加粗）、状态、团队名称（彩色），去除负责人和多余信息

**数据固化与重建**
- `day_allocations` 数据导出为 `server/data/day_allocations_export.json`，不受代码改动影响
- seedData 改为优先从 JSON 文件加载，硬编码 MATRIX 降级为 fallback
- bringup 日期变化时自动重建 `day_allocations` 以匹配新日期范围

**权限细化**
- Domain Owner（`owner` 角色）可以看到所有平台详情但完全只读
- 类型/位置/OS/BMC/JTAG/状态/删除/新增 等编辑功能仅 admin 可见

**默认用户**
- 新增 iod 只读账号（Domain Owner, 显示名 IOD）

#### Bug 修复
- `PUT /api/teams/day-allocate` 保存失败（UNIQUE 约束不匹配 → 改为 DELETE + INSERT）
- `GET /api/teams/day-allocations` 添加 `Cache-Control: no-store` 防止缓存
- 平台列表页 `chip.platform_id` 查询支持 NULL 值
- 编辑保存后 `_asic_id` 和 `_boundChips` 立即刷新，无需切换页面
- 数据库硬编码的旧项目名已全部整改为当前默认项目，避免空项目反复出现

---

### v1.0.0 — DEMO-PROJ Bringup 平台分配管理 (2026-07-30)

在 v0.5.0 基础上，针对 **BU 阶段** 的 14 天团队-平台矩阵进行重构。

#### 新功能

**团队分配页面全面重构**
- **上下两栏矩阵布局**：上栏为"预分配"矩阵，下栏为"当前活跃"矩阵
- **BU × 14天时间轴**：竖轴为 BU 平台（BU1-BU15），横轴为 Bringup 14 天日期范围
- **格子级分配**：管理员点「编辑分配」进入编辑模式，每个格子下拉框选择团队，选中即永久存储
- **编辑 Bringup 时间**：日历日期选择器选起始日（自动+13天 = 14天），保存后时间轴实时刷新
- **团队颜色标签**：每个团队分配固定色值（18色 + TEAM_COLOR_MAP），格子内显示带颜色的团队名
- **当前活跃矩阵**：展示当天有活跃预约的平台，只读显示

**平台列表页面扩展**
- **11 列合并显示**：平台 / 类型 / ASIC ID / 实验室位置 / 主板 / OS 信息（IP+MAC+用户名密码） / BMC 信息（IP+MAC+用户名密码） / JTAG 信息（编号+IP+MAC） / 预分配团队 / 当前活跃 / 操作
- **类型/实验室位置表格内直接编辑**：admin 可下拉选择（socket/solder_down/oam；三楼/十楼/健康城102），非 admin 只读；三楼以外的实验室位置统一写「健康城102」（历史值「其他」已自动迁移）
- **JTAG 条件显示**：仅 `jtag_enabled=true` 时显示 JTAG 行
- **详情弹窗芯片 tab 精简**：4 列（平台 / ASIC ID / 芯片型号 / 编辑/删除操作）
- **预分配团队只读**：移除旧的"编辑预分配团队"对话框，数据由团队分配页面统一管理
- **状态列 admin 保护**：非 admin 看到颜色标签而非下拉框

**权限体系加固**
- 类型/位置/状态下拉框仅 admin 可编辑
- 编辑分配/编辑时间按钮仅 admin 可见
- 新增平台/删除平台按钮仅 admin 可见

**数据持久化**
- 新增 `day_allocations` 表：支持按平台+天+团队的细粒度分配存储
- `platforms.js` 预分配团队查询从 `stage_allocations` 切换为 `day_allocations`
- 三个新 API：`GET/PUT/DELETE /api/teams/day-allocate`
- Bringup 日期从硬编码改为 `system_config` 表存储（`bringup_start`/`bringup_end`）

**杂项改进**
- 项目切换隔离：团队分配/平台列表/芯片信息页面隐藏顶栏项目选择器
- 添加 MBIST 团队和登录用户（mbist）
- 日期编辑从周编号（`weekStartDate()`）改为 MM-DD 字符串解析
- App.vue 顶栏项目选择区加 `v-if` 条件显隐

**Bug 修复**
- SQL `LIKE '%BU1%'` 误匹配 BU10/BU11 等问题 → 改为 `','||platforms||',' LIKE '%,BU1,%'`

---

### v0.5.0 — 硬件资源管理平台 初始版本 (2026-07-28)

Bringup FE + FST + PVT 阶段团队-平台分配管理。

#### 功能
- 阶段规划 Gantt 图（按周显示 FE/FST/PVT 各阶段团队分配）
- 平台列表 CRUD：平台创建、编辑配置（IP/位置/主板）、删除
- 团队管理：定义团队名称、颜色、负责人
- 用户管理：创建登录用户，支持 admin / team 角色
- 预约管理：预约/归还平台，状态自动切换
- Dashboard 总览：平台占用统计、各阶段进展
- 芯片信息管理：为每个平台添加/编辑/删除芯片
- 登录验证：基于 localStorage 的用户认证

#### 状态颜色区分
- **Dashboard 阶段卡片**：BU（红）、FE（黄）、FST（蓝）、PVT（绿）
- **平台状态**：空闲（success 绿）、使用中（warning 橙）、维护中（danger 红）
- **预约状态**：活跃中（warning 橙）、已完成（info 灰）
- **角色标签**：管理员（danger 红）、Domain Owner（success 绿）

#### 技术栈
- 前端：Vue 3 + Element Plus
- 后端：Express + better-sqlite3
- 数据库：SQLite

#### 页面结构
- Dashboard.vue — 总览看板
- PlatformView.vue — 平台列表（含新建/编辑/删除/预约）
- TeamView.vue — 团队分配表单（切换阶段 + 粗粒度团队→平台勾选）
- ChipInfo.vue — 芯片信息列表
- GanttView.vue — 阶段规划甘特图

---

## 技术栈

- **前端**：Vue 3 + Element Plus + Vite 8 (Rolldown)
- **后端**：Express + better-sqlite3
- **数据库**：SQLite（单文件 `server/src/data/hardware_reservation.db`）

## 启动

```bash
# 后端（PM2）
pm2 start server/src/index.js --name hardware-reservation

# 前端（开发模式）
cd client && npm run dev

# 前端（生产构建）
cd client && npm run build
```

## 默认用户

统一账号库（`users` 表）。**账号与默认密码不写入版本库**：首次部署在 `~/skills/.env` 配置 `INITIAL_USERS`（JSON 数组）或 `ADMIN_PASSWORD`（单管理员）自动建号，或直接操作数据库 `users` 表（先备份）。`users` 表与其它内部系统共用统一账号库。
## 团队分配操作流程

1. admin 登录 → 导航到「团队分配」页面
2. 点击「编辑时间」选择 Bringup 阶段起始日期（自动展示 14 天）
3. 点击「编辑分配」→ 每个格子出现团队下拉框
4. 选择团队 → 格子立即显示颜色标签 + 团队名（实时存入 `day_allocations` 表）
5. 再次点击「退出分配」完成编辑
6. 平台列表页面的「预分配团队」列自动同步（查询 `day_allocations` 聚合结果）

## 数据库表结构

```
platforms              — BU1-BU15 平台
stages                 — BU/FE/FST/PVT 阶段定义
stage_allocations      — v0.5 遗留：粗粒度团队→平台分配（v1.0 仅用于初始导入）
day_allocations        — v1.0 新增：细粒度格子级分配（platform_id + date_stamp + team_id）
reservations           — 预约记录
chips                  — 芯片信息（ASIC ID / 型号等）
teams                  — 团队定义（id / display_name / color / owners）
users                  — 登录用户（name / role / team_id / display_name）
system_config          — 系统配置（current_stage, bringup_start, bringup_end 等）
```

## 页面路由

| 路由 | 页面 | 说明 |
|------|------|------|
| / | Dashboard | 总览看板 |
| /platforms | 平台列表 | 11 列网格，admin 可编辑类型/位置/状态 |
| /teams | 团队分配 | BU × 14 天矩阵，预分配 + 当前活跃 |
| /chips | 芯片信息 | 全平台芯片列表 |
| /gantt | 阶段规划 | v0.5 遗留的甘特图 |