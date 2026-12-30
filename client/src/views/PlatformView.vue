<template>
  <div class="platform-view">
    <el-card shadow="never">
      <template #header>
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <span style="font-weight:600;">平台列表 & 详情</span>
          <div style="display:flex;align-items:center;gap:8px;">
            <el-button v-if="isAdmin" size="small" type="warning" :loading="batchFetching" @click="fetchAllAsic">一键获取所有ASIC</el-button>
            <el-button size="small" @click="showSshHelp">SSH 连接设置</el-button>
            <el-dropdown v-if="isAdmin" @command="handleNewPlatform">
              <el-button size="small" type="success" :icon="Plus">新增平台</el-button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="new">新建平台</el-dropdown-item>
                  <el-dropdown-item command="copy">从已有平台复制</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>
        </div>
      </template>

      <el-table :data="sortedPlatforms" stripe size="small" style="width:100%;">
        <el-table-column prop="label" label="平台" width="70" />
        <el-table-column label="类型" width="100">
          <template #default="{row}">
            <el-select v-if="isAdmin && row._editing" v-model="row._type" size="small" style="width:88px;">
              <el-option label="Socket" value="socket" />
              <el-option label="Solder Down" value="solder_down" />
              <el-option label="OAM" value="oam" />
            </el-select>
            <el-tag v-else :type="typeTagType(row.type)" size="small">{{ typeLabel(row.type) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="ASIC ID" min-width="140" show-overflow-tooltip>
          <template #default="{row}">
            <el-select v-if="isAdmin && row._editing" v-model="row._asic_id" size="small" style="width:100%;" placeholder="选择 ASIC ID" clearable>
              <el-option v-for="c in (row.chips || [])" :key="c.asic_id" :label="c.asic_id" :value="c.asic_id" />
            </el-select>
            <div v-else-if="row._boundChips && row._boundChips.length" style="line-height:1.5;">
              <div v-for="c in row._boundChips" :key="c.asic_id" style="font-size:11px;">{{ c.asic_id }}</div>
            </div>
            <span v-else style="color:#ccc;">-</span>
            <el-button v-if="canManageReservations && !row._editing" size="small" type="primary" plain style="margin-top:4px;"
              :loading="!!row._fetchingAsic" @click="fetchAsicId(row)"
              title="SSH 平台 OS IP → 同步并编译 br_debug → 运行 gpu_debugger 获取 ASIC ID 并写回平台">获取ASIC</el-button>
          </template>
        </el-table-column>
        <el-table-column label="已更新" width="80">
          <template #default="{row}">
            <el-tag :type="row.asicUpdated ? 'success' : 'info'" size="small"
              :title="row.asicUpdated ? ('最近获取成功时间: ' + row.asicUpdatedAt) : '尚未通过「获取ASIC」更新'">{{ row.asicUpdated ? 'yes' : 'no' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="实验室位置" width="120">
          <template #default="{row}">
            <el-select v-if="isAdmin && row._editing" v-model="row._location" size="small" style="width:120px;">
              <el-option label="十楼" value="十楼" />
              <el-option label="三楼" value="三楼" />
              <el-option label="健康城102" value="健康城102" />
            </el-select>
            <el-tag v-else size="small" style="border:none;">{{ row.location || '-' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="主板" width="120">
          <template #default="{row}">
            <el-input v-if="isAdmin && row._editing" v-model="row._motherboard" size="small" placeholder="主板/CPU" />
            <span v-else>{{ row.config?.motherboard || row.config?.cpu || '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="OS 信息" min-width="200">
          <template #default="{row}">
            <template v-if="isAdmin && row._editing">
              <el-input v-model="row._os_ip" size="small" placeholder="OS IP" style="width:100%;margin-bottom:2px;" />
              <el-input v-model="row._os_user" size="small" placeholder="用户" style="width:48%;margin-right:2%;" />
              <el-input v-model="row._os_pass" size="small" placeholder="密码" style="width:48%;" />
            </template>
            <div v-else-if="row.config?.os || row.config?.ip" style="line-height:1.5;font-size:11px;">
              <div v-if="row.config?.os" style="font-family:monospace;">OS: {{ row.config.os }}</div>
              <div style="display:flex;align-items:center;flex-wrap:wrap;gap:2px;">
                <span style="color:#999;">IP:</span>
                <span v-if="row.config?.ip" class="ssh-link" :title="'点击复制: ssh ' + (row.config.os_user || 'root') + '@' + row.config.ip" @click.stop="copyUserIp(row.config)">{{ row.config.ip }}</span>
                <span v-else style="font-family:monospace;color:#409EFF;">-</span>
                <el-dropdown v-if="row.config?.ip" trigger="click" size="small" style="margin-left:2px;"
                  @command="(cmd) => handleCopyCmd(cmd, row)">
                  <el-button size="small" link type="primary" style="padding:0;" @click.stop>复制</el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item command="moba">MobaXterm 链接（含密码）</el-dropdown-item>
                      <el-dropdown-item command="ssh">SSH 命令</el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
              <div><span style="color:#999;">用户/密码:</span> {{ row.config.os_user || '-' }}/{{ row.config.os_pass || '-' }}</div>
            </div>
            <span v-else style="color:#ccc;">-</span>
          </template>
        </el-table-column>
        <el-table-column label="BMC 信息" min-width="200">
          <template #default="{row}">
            <template v-if="isAdmin && row._editing">
              <el-input v-model="row._bmc_ip" size="small" placeholder="BMC IP" style="width:100%;margin-bottom:2px;" />
              <el-input v-model="row._bmc_user" size="small" placeholder="用户" style="width:48%;margin-right:2%;" />
              <el-input v-model="row._bmc_pass" size="small" placeholder="密码" style="width:48%;" />
            </template>
            <div v-else-if="row.config?.bmc_ip" style="line-height:1.5;font-size:11px;">
              <div><span style="color:#999;">IP:</span> <span style="font-family:monospace;color:#409EFF;">{{ row.config.bmc_ip }}</span></div>
              <div><span style="color:#999;">用户/密码:</span> {{ row.config.bmc_user || '-' }}/{{ row.config.bmc_pass || '-' }}</div>
            </div>
            <span v-else style="color:#ccc;">-</span>
          </template>
        </el-table-column>
        <el-table-column label="JTAG 信息" min-width="280">
          <template #default="{row}">
            <template v-if="isAdmin && row._editing">
              <div style="display:flex;align-items:center;gap:4px;margin-bottom:4px;">
                <el-switch v-model="row._jtag_connected" size="small" active-text="已连接" inactive-text="未连接"
                  @change="val => { if(!val) { row._jtag_box=''; row._jtag_ip=''; } }" />
              </div>
              <div v-if="row._jtag_connected" style="display:flex;flex-direction:column;gap:2px;">
                <el-input v-model="row._jtag_box" size="small" placeholder="JTAG ID" style="width:100%;" />
                <el-input v-model="row._jtag_ip" size="small" placeholder="JTAG IP" style="width:100%;" />
              </div>
            </template>
            <template v-else-if="isAdmin">
              <div style="display:flex;flex-direction:column;gap:2px;font-size:11px;">
                <div><span style="color:#999;">JTAG:</span> <span :style="{color: row.config?.jtag_box ? '#409EFF' : '#ccc'}">{{ row.config?.jtag_box || '未连接' }}</span></div>
                <div v-if="row.config?.jtag_box"><span style="color:#999;">IP:</span> <span style="font-family:monospace;">{{ row.config.jtag_ip || '-' }}</span></div>
              </div>
            </template>
            <div v-else-if="row.config?.jtag_box" style="line-height:1.5;font-size:11px;">
              <div><span style="color:#999;">JTAG:</span> {{ row.config.jtag_box }}</div>
              <div><span style="color:#999;">IP:</span> <span style="font-family:monospace;color:#409EFF;">{{ row.config.jtag_ip || '-' }}</span></div>
            </div>
            <span v-else style="color:#ccc;">-</span>
          </template>
        </el-table-column>
        <el-table-column label="预分配团队" min-width="180">
          <template #default="{row}">
            <div style="display:flex;flex-wrap:wrap;gap:2px;">
              <span v-if="row.allocatedTeams && row.allocatedTeams.length">
                <el-tag v-for="t in row.allocatedTeams" :key="t.team_id" size="small"
                  :style="{background: t.team_color+'22', color: t.team_color, borderColor: t.team_color+'44', margin:'2px'}">
                  {{ t.team_name }}
                </el-tag>
              </span>
              <span v-else style="color:#999;">-</span>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="当前活跃预约" width="120">
          <template #default="{row}">
            <span v-if="row.activeTeams && row.activeTeams.length">
              <el-tag v-for="t in row.activeTeams" :key="t.team_id" size="small"
                :style="{background: t.team_color+'22', color: t.team_color, borderColor: t.team_color+'44', margin:'2px'}">
                {{ t.team_name }}
              </el-tag>
            </span>
            <span v-else style="color:#ccc;">-</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="350">
          <template #default="{row}">
            <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
              <template v-if="isAdmin && !row._editing">
                <el-button size="small" type="warning" @click="startPlatformEdit(row)">编辑</el-button>
              </template>
              <template v-if="isAdmin && row._editing">
                <el-button size="small" type="primary" @click="savePlatformEdit(row)">完成</el-button>
                <el-button size="small" @click="cancelPlatformEdit(row)">取消</el-button>
              </template>
              <el-button size="small" type="danger" v-if="isAdmin && !row._editing" @click="handleDeletePlatform(row)">删除</el-button>
              <el-select
                v-if="isAdmin && !row._editing"
                v-model="row.status"
                size="small"
                :style="{width:'100px'}"
                :loading="row._statusLoading"
                @change="(val) => handleStatusChange(row, val)"
                :class="'status-select-' + row.status"
              >
                <el-option label="空闲" value="idle" />
                <el-option label="使用中" value="in_use" />
                <el-option label="维护中" value="maintenance" />
              </el-select>
              <el-tag v-if="!isAdmin" :type="row.status === 'idle' ? 'success' : row.status === 'in_use' ? 'warning' : 'danger'" size="small">{{ {idle:'空闲',in_use:'使用中',maintenance:'维护中'}[row.status] || row.status }}</el-tag>
              <el-button v-if="canManageReservations" size="small" type="success" @click="showQuickReserve(row)" :disabled="!canReserveThisPlatform(row)">预约</el-button>
              <el-button size="small" type="primary" @click="showDetail(row)">详情</el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 平台详情对话框 -->
    <el-dialog v-model="detailVisible" :title="detailPlatform?.label + ' 详情'" width="720px">
      <template v-if="detailPlatform">
        <el-tabs type="border-card">
          <!-- 基本信息 -->
          <el-tab-pane label="基本信息">
            <el-descriptions :column="2" border size="small">
              <el-descriptions-item label="平台ID">{{ detailPlatform.id }}</el-descriptions-item>
              <el-descriptions-item label="状态">
                <el-tag :type="detailPlatform.status === 'idle' ? 'success' : detailPlatform.status === 'in_use' ? 'warning' : detailPlatform.status === 'maintenance' ? 'danger' : 'info'" size="small">
                  {{ statusLabel(detailPlatform.status) }}
                </el-tag>
              </el-descriptions-item>
              <el-descriptions-item label="IP地址">
                <span v-if="detailConfig.ip" class="ssh-link" :title="'点击复制: ssh ' + (detailConfig.os_user || 'root') + '@' + detailConfig.ip" @click.stop="copyUserIp(detailConfig)">{{ detailConfig.ip }}</span>
                <span v-else style="font-family:monospace;">-</span>
              </el-descriptions-item>
              <el-descriptions-item label="位置">
                <span>{{ detailPlatform.location || '-' }}</span>
              </el-descriptions-item>
              <el-descriptions-item label="主板/CPU">
                {{ detailConfig.cpu || detailConfig.motherboard || '-' }}
              </el-descriptions-item>
              <el-descriptions-item label="Memory">
                {{ detailConfig.memory || '-' }}
              </el-descriptions-item>
              <el-descriptions-item label="Disk/存储">
                {{ detailConfig.disk || '-' }}
              </el-descriptions-item>
              <el-descriptions-item label="操作系统">
                {{ detailConfig.os || '-' }}
              </el-descriptions-item>
              <el-descriptions-item label="分配团队" :span="2">
                <span v-if="detailPlatform.allocatedTeams?.length">
                  <el-tag v-for="t in detailPlatform.allocatedTeams" :key="t.team_id" size="small"
                    :style="{background: t.team_color+'22', color: t.team_color, borderColor: t.team_color+'44', margin:'2px'}">
                    {{ t.team_name }}
                  </el-tag>
                </span>
                <span v-else>-</span>
              </el-descriptions-item>
              <el-descriptions-item label="备注" :span="2">
                {{ detailConfig.remark || '-' }}
              </el-descriptions-item>
            </el-descriptions>

            <!-- 操作按钮 -->
            <div style="margin-top:12px;display:flex;gap:8px;">
              <el-button v-if="isAdmin" size="small" type="primary" @click="showConfigEdit(detailPlatform)">编辑配置</el-button>
              <el-button v-if="canManageReservations" size="small" type="success" @click="showQuickReserve(detailPlatform)" :disabled="detailPlatform.status==='maintenance' || !canReserveThisPlatform(detailPlatform)">
                快速预约
              </el-button>
            </div>
          </el-tab-pane>

          <!-- 芯片信息 -->
          <el-tab-pane label="芯片信息">
            <div style="margin-bottom:8px;">
              <el-button v-if="isAdmin" size="small" type="primary" @click="addChipForPlatform(detailPlatform.id)" :icon="Plus">添加芯片</el-button>
            </div>
            <el-table :data="detailChips" size="small" v-if="detailChips.length" style="width:100%;">
              <el-table-column label="平台" width="70">
                <template #default="{row}">
                  <span>{{ detailPlatform?.label }}</span>
                </template>
              </el-table-column>
              <el-table-column prop="asic_id" label="ASIC ID" width="200" show-overflow-tooltip />
              <el-table-column prop="type" label="芯片型号" width="160" />
              <el-table-column label="操作" width="130">
                <template #default="{row}">
                  <el-button v-if="isAdmin" size="small" text type="primary" @click="editChipInDetail(row)">编辑</el-button>
                  <el-button v-if="isAdmin" size="small" text type="danger" @click="delChipInDetail(row)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>
            <el-empty v-else description="暂无芯片信息" :image-size="60" />
          </el-tab-pane>

          <!-- 预约记录 -->
          <el-tab-pane label="预约记录">
            <el-table :data="detailReservations" size="small" max-height="300">
              <el-table-column prop="team_name" label="团队" width="120" />
              <el-table-column prop="owner" label="负责人" width="100" />
              <el-table-column prop="purpose" label="用途" min-width="160" />
              <el-table-column prop="status" label="状态" width="80">
                <template #default="{row}">
                  <el-tag :type="row.status==='active'?'warning':'info'" size="small">{{ row.status==='active'?'使用中':'已完成' }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column prop="started_at" label="开始时间" width="150" />
              <el-table-column label="结束时间" width="150">
                <template #default="{row}">
                  <span>{{ row.ended_at || '-' }}</span>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <!-- 操作日志 -->
          <el-tab-pane label="操作日志">
            <el-table :data="detailLogs" size="small" max-height="300">
              <el-table-column prop="created_at" label="时间" width="160" />
              <el-table-column prop="action" label="操作" width="100" />
              <el-table-column prop="team_name" label="团队" width="100" />
              <el-table-column prop="detail" label="详情" />
            </el-table>
          </el-tab-pane>
        </el-tabs>
      </template>
    </el-dialog>

        <!-- 批量获取 ASIC ID 结果对话框 -->
    <el-dialog v-model="asicBatchVisible" title="一键获取所有 ASIC ID 结果" width="780px">
      <div style="margin-bottom:8px;font-size:13px;">
        项目 <b>{{ asicBatchProject }}</b>：共 <b>{{ asicBatchResults.length }}</b> 台，
        <span style="color:#67C23A;">成功 {{ asicBatchSuccess.length }} 台</span>，
        <span style="color:#F56C6C;">失败 {{ asicBatchFail.length }} 台</span>，
        <span style="color:#909399;">跳过 {{ asicBatchSkipped.length }} 台（维护中）</span>
        <span v-if="asicBatchElapsed">（总耗时 {{ asicBatchElapsed }}s）</span>
      </div>
      <el-table :data="asicBatchResults" size="small" max-height="420" stripe>
        <el-table-column prop="label" label="平台" width="90" />
        <el-table-column label="结果" width="80">
          <template #default="{row}">
            <el-tag :type="row.skipped ? 'info' : (row.ok ? 'success' : 'danger')" size="small">{{ row.skipped ? '跳过' : (row.ok ? '成功' : '失败') }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="asicId" label="ASIC ID" width="150">
          <template #default="{row}">{{ row.ok ? row.asicId : '-' }}</template>
        </el-table-column>
        <el-table-column prop="error" label="失败原因" min-width="260" show-overflow-tooltip>
          <template #default="{row}">{{ row.ok ? '-' : row.error }}</template>
        </el-table-column>
        <el-table-column label="耗时(s)" width="80">
          <template #default="{row}">{{ row.elapsedSec }}</template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button type="primary" @click="asicBatchVisible = false">关闭</el-button>
      </template>
    </el-dialog>

<!-- SSH 连接设置帮助对话框 -->
    <el-dialog v-model="sshHelpVisible" title="SSH 一键连接设置" width="620px">
      <div style="line-height:1.8;font-size:13px;">
        <p>平台 IP 的用法：<b>点击 IP 直接复制</b> <code>ssh user@10.0.0.11</code>（完整 SSH 命令）到剪贴板，粘贴到 <b>MobaXterm 快速连接（Quick Connect）</b>或任意终端即可发起 SSH；或用 IP 旁的「复制」菜单复制 <b>MobaXterm 链接（含密码）</b> <code>ssh://user:pass@10.0.0.11</code>，给任何客户端/同事直接使用。</p>

        <el-divider content-position="left"><b>方式一：复制链接后用浏览器唤起 MobaXterm（可选）</b></el-divider>
        <ol style="margin:0;padding-left:20px;">
          <li>点击下方按钮下载 <b>ssh-mobaxterm-setup.bat</b>（把本机 MobaXterm 注册为 ssh:// 协议的打开程序）</li>
          <li>双击运行（如被 SmartScreen 拦截，点「更多信息 → 仍要运行」）</li>
          <li>完全关闭浏览器再重新打开（浏览器会缓存协议关联）</li>
          <li>点 IP 旁「复制 → MobaXterm 链接（含密码）」，把链接粘贴到<b>浏览器地址栏</b>回车</li>
          <li>浏览器首次会弹确认框 → 勾选「总是允许」→ MobaXterm 自动打开新会话，用户名/密码已带出</li>
        </ol>
        <div style="margin-top:8px;">
          <el-button type="primary" size="small" @click="downloadSshSetup">下载 ssh-mobaxterm-setup.bat</el-button>
        </div>

        <el-divider content-position="left"><b>方式二：MobaXterm 内手动开启协议（不下载脚本）</b></el-divider>
        <p style="margin:0;">MobaXterm → <b>Settings → General</b> → 勾选 <b>Associate URL Protocol (ssh://, telnet://...)</b> → OK → 重启浏览器生效。效果与方式一相同（地址栏粘贴 ssh:// 链接直接唤起）。</p>

        <el-divider content-position="left"><b>方式三：其他 SSH 客户端 / 终端</b></el-divider>
        <p style="margin:0;">点 IP 旁「复制 → <b>SSH 命令</b>」复制 <code>ssh user@10.0.0.11</code>，粘贴到任意 SSH 客户端 / 其他终端；或直接点 IP 复制 <code>user@10.0.0.11</code>。</p>

        <el-alert type="info" :closable="false" style="margin-top:10px;" title="SSH 账户/密码见平台行内「用户/密码」列。" />
      </div>
      <template #footer>
        <el-button type="primary" @click="sshHelpVisible = false">知道了</el-button>
      </template>
    </el-dialog>

    <!-- 平台配置编辑对话框 -->
    <el-dialog v-model="configVisible" :title="'编辑 ' + (configPlatform?.label || '') + ' 配置'" width="500px">
      <el-form :model="configForm" label-width="90px">
        <el-form-item label="IP地址">
          <el-input v-model="configForm.ip" placeholder="例如: 192.168.1.100" />
        </el-form-item>
        <el-form-item label="位置">
          <el-select v-model="configForm.location" placeholder="选择实验室位置" style="width:100%;">
            <el-option label="十楼" value="十楼" />
            <el-option label="三楼" value="三楼" />
            <el-option label="健康城102" value="健康城102" />
            <el-option label="未设置" value="" />
          </el-select>
        </el-form-item>
        <el-form-item label="主板/CPU">
          <el-input v-model="configForm.cpu" placeholder="例如: Intel Xeon Gold 6426Y" />
        </el-form-item>
        <el-form-item label="Memory">
          <el-input v-model="configForm.memory" placeholder="例如: 512GB DDR5" />
        </el-form-item>
        <el-form-item label="存储">
          <el-input v-model="configForm.disk" placeholder="例如: 2TB NVMe SSD" />
        </el-form-item>
        <el-form-item label="操作系统">
          <el-input v-model="configForm.os" placeholder="例如: Ubuntu 22.04" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="configForm.remark" type="textarea" :rows="2" placeholder="补充信息" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="configVisible = false">取消</el-button>
        <el-button type="primary" @click="saveConfig" :loading="configSaving">保存</el-button>
      </template>
    </el-dialog>

    <!-- 快速预约对话框 -->
    <el-dialog v-model="reserveVisible" title="快速预约" width="420px">
      <el-form :model="reserveForm" label-width="80px">
        <el-form-item label="平台">
          <el-input :model-value="reservePlatformRef?.label" disabled />
        </el-form-item>
        <el-form-item label="团队">
          <el-select v-model="reserveForm.teamId" filterable style="width:100%" placeholder="选择团队" :disabled="isOwner">
            <el-option v-for="t in teams" :key="t.id" :label="t.display_name" :value="t.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="负责人">
          <el-input v-model="reserveForm.owner" disabled placeholder="自动填入当前用户" />
        </el-form-item>
        <el-form-item label="预约方式">
          <el-radio-group v-model="reserveForm.mode">
            <el-radio-button value="hourly">按小时预约</el-radio-button>
            <el-radio-button value="longterm">长期预约</el-radio-button>
          </el-radio-group>
        </el-form-item>
        <el-form-item v-if="reserveForm.mode === 'hourly'" label="时长(小时)">
          <div style="width:100%;">
            <div style="display:flex;align-items:center;gap:8px;">
              <el-input-number v-model="reserveForm.hours" :min="1" :max="24" size="small" controls-position="right" />
              <span style="font-size:12px;color:#8b93a7;">小时后自动释放（最长24小时）</span>
            </div>
            <div style="margin-top:6px;font-size:12px;color:#4f8cff;font-variant-numeric:tabular-nums;">
              预计 {{ reserveEndPreview }} 自动释放，到期后需重新预约
            </div>
          </div>
        </el-form-item>
        <el-form-item v-else label="说明">
          <span style="font-size:12px;color:#8b93a7;">长期预约不自动释放，到期需手动释放</span>
        </el-form-item>
        <el-form-item label="理由" :required="reserveForm.mode === 'longterm'">
          <el-input v-model="reserveForm.purpose" type="textarea" :rows="2" :placeholder="reserveForm.mode === 'longterm' ? '请填写预约理由（必填）' : '测试用途描述（可选）'" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="reserveVisible = false">取消</el-button>
        <el-button type="primary" @click="doReserve" :loading="reserving">确定预约</el-button>
      </template>
    </el-dialog>

    <!-- 平台内添加芯片对话框 -->
    <el-dialog v-model="chipDialogVisible" :title="'为 ' + (chipPlatformLabel || '') + ' 添加芯片'" width="450px">
      <el-form :model="chipForm" label-width="80px">
        <el-form-item label="槽位">
          <el-input v-model="chipForm.slot" placeholder="例如: Slot0" />
        </el-form-item>
        <el-form-item label="序列号">
          <el-input v-model="chipForm.serial" placeholder="芯片序列号" />
        </el-form-item>
        <el-form-item label="型号">
          <el-input v-model="chipForm.type" placeholder="例如: CHIP-001" />
        </el-form-item>
        <el-form-item label="状态">
          <el-select v-model="chipForm.status" style="width:100%">
            <el-option label="空闲" value="idle" />
            <el-option label="测试中" value="testing" />
            <el-option label="已完成" value="done" />
            <el-option label="失败" value="failed" />
          </el-select>
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="chipForm.remark" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="chipDialogVisible = false">取消</el-button>
        <el-button type="primary" @click="saveChipInDetail" :loading="chipSaving">保存</el-button>
      </template>
    </el-dialog>

    <!-- 从已有平台复制对话框 -->
    <el-dialog v-model="copyDialogVisible" title="从已有平台复制" width="650px">
      <el-table :data="_copyPlatforms" stripe size="small" @row-click="handleCopySelect" highlight-current-row>
        <el-table-column prop="id" label="平台" width="80" />
        <el-table-column label="IP地址" width="130">
          <template #default="{row}">
            <span style="font-family:monospace;">{{ row.config?.ip || '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="主板" width="120">
          <template #default="{row}">{{ row.config?.cpu || row.config?.motherboard || '-' }}</template>
        </el-table-column>
        <el-table-column label="Memory" width="100">
          <template #default="{row}">{{ row.config?.memory || '-' }}</template>
        </el-table-column>
        <el-table-column label="位置" width="100">
          <template #default="{row}">{{ row.config?.location || row.location || '-' }}</template>
        </el-table-column>
        <el-table-column label="操作" width="100">
          <template #default="{row}">
            <el-button size="small" type="primary" @click.stop="handleCopySelect(row)">选择</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div style="margin-top:8px;font-size:12px;color:#999;">点击行或「选择」按钮复制平台配置信息</div>
      <template #footer>
        <el-button @click="copyDialogVisible = false">取消</el-button>
      </template>
    </el-dialog>
  </div>

  <!-- 管理员：编辑预分配团队 -->
  <el-dialog v-model="teamAllocVisible" title="编辑预分配团队" width="450px">
    <el-checkbox-group v-model="teamAllocSelected">
      <el-checkbox v-for="t in teams" :key="t.id" :label="t.id" :value="t.id" style="margin:6px 8px;">
        <span :style="{color: t.color, fontWeight:500}">{{ t.display_name }}</span>
      </el-checkbox>
    </el-checkbox-group>
    <template #footer>
      <el-button @click="teamAllocVisible = false">取消</el-button>
      <el-button type="primary" @click="saveTeamAlloc" :loading="teamAllocSaving">保存</el-button>
    </template>
  </el-dialog>

  <!-- 管理员：用户管理 -->
  <div v-if="isAdmin" class="platform-view" style="margin-top:16px;">
    <el-card shadow="never">
      <template #header>
        <div style="display:flex;align-items:center;justify-content:space-between;">
          <span style="font-weight:600;">用户管理</span>
          <el-button size="small" type="primary" :icon="Plus" @click="showAddUserDialog = true">添加用户</el-button>
        </div>
      </template>
      <el-table :data="allUsers" stripe size="small">
        <el-table-column prop="display_name" label="用户名" width="120" />
        <el-table-column prop="name" label="登录名" width="120" />
        <el-table-column label="角色" width="120">
          <template #default="{row}">
            <el-tag :type="row.role === 'admin' ? 'danger' : 'success'" size="small">{{ row.role === 'admin' ? '管理员' : 'Domain Owner' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="160">
          <template #default="{row}">
            <el-button size="small" type="primary" @click="showEditUser(row)" :disabled="row.name === 'admin'">编辑</el-button>
            <el-button size="small" type="danger" @click="handleDeleteUser(row)" :disabled="row.name === 'admin'">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- 添加用户对话框 -->
    <el-dialog v-model="showAddUserDialog" title="添加用户" width="400px">
      <el-form :model="addUserForm" label-width="80px">
        <el-form-item label="登录名">
          <el-input v-model="addUserForm.name" placeholder="登录名" />
        </el-form-item>
        <el-form-item label="密码">
          <el-input v-model="addUserForm.password" type="password" placeholder="密码" />
        </el-form-item>
        <el-form-item label="显示名">
          <el-input v-model="addUserForm.display_name" placeholder="显示名称" />
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="addUserForm.role" style="width:100%">
            <el-option label="Domain Owner" value="owner" />
            <el-option label="管理员" value="admin" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAddUserDialog = false">取消</el-button>
        <el-button type="primary" @click="handleAddUser" :loading="addingUser">添加</el-button>
      </template>
    </el-dialog>
    <!-- 编辑用户对话框 -->
    <el-dialog v-model="showEditUserDialog" title="编辑用户" width="400px">
      <el-form :model="editUserForm" label-width="80px">
        <el-form-item label="登录名">
          <el-input v-model="editUserForm.name" disabled />
        </el-form-item>
        <el-form-item label="密码">
          <el-input v-model="editUserForm.password" type="password" placeholder="留空则不修改密码" />
        </el-form-item>
        <el-form-item label="显示名">
          <el-input v-model="editUserForm.display_name" placeholder="显示名称" />
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="editUserForm.role" style="width:100%">
            <el-option label="Domain Owner" value="owner" />
            <el-option label="管理员" value="admin" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showEditUserDialog = false">取消</el-button>
        <el-button type="primary" @click="handleEditUser" :loading="editingUser">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, inject } from 'vue'
import { Plus } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import api from '@/api'
import { getPlatforms, getPlatformDetail, updatePlatformStatus, updatePlatformConfig, reservePlatform, getStages, createChip, updateChip, deleteChip, fetchPlatformAsic, fetchAllPlatformAsic } from '@/api'

const currentProject = inject('currentProject', ref(''))

const platforms = ref([])
const currentStage = ref('')
const teams = ref([])

/** 判断当前用户是否为管理员 */
const isAdmin = computed(() => {
  const u = localStorage.getItem('hw_reservation_user')
  if (!u) return false
  try { return JSON.parse(u).role === 'admin' } catch(e) { return false }
})
/** owner(domain owner): 可预约/释放本团队已预分配平台(后端按 day_allocations 鉴权) */
const isOwner = computed(() => {
  const u = localStorage.getItem('hw_reservation_user')
  if (!u) return false
  try { return JSON.parse(u).role === 'owner' } catch(e) { return false }
})
const canManageReservations = computed(() => isAdmin.value || isOwner.value)

// ---- owner 可预约平台判定 (按 day_allocations 预分配) ----
const currentUserName = computed(() => { try { const u = JSON.parse(localStorage.getItem('hw_reservation_user') || '{}'); return u.name || '' } catch(e) { return '' } })
const dayAllocCache = ref([])
const teamReservablePlatforms = computed(() => {
  const map = {}
  for (const row of (dayAllocCache.value || [])) {
    if (!row || !row.team_id || !row.platform_id) continue
    if (!map[row.team_id]) map[row.team_id] = new Set()
    map[row.team_id].add(row.platform_id)
  }
  return map
})
function ownerCanReservePlatform(platformId) {
  if (!isOwner.value) return true
  const allowed = (teamReservablePlatforms.value || {})[currentUserName.value]
  return !!(allowed && allowed.has(platformId))
}
// 平台是否有团队信息(当前阶段至少预分配给一个团队) —— 无团队信息不可预约(2026-09-28)
// (2026-10-02 修复: 共享平台判定) 除预分配(day_allocations/allocatedTeams)外,
// 平台有活跃预约(activeTeams, 正被其他团队共享使用) 同样视为"有团队信息"可预约,
// 否则 in_use 但无 day_allocations 的共享平台被误判"无团队信息"(如 BU15 被 jtag/board 共享).
function platformHasTeamInfo(p) {
  if (p.allocatedTeams && p.allocatedTeams.length) return true
  if (p.activeTeams && p.activeTeams.length) return true
  return (dayAllocCache.value || []).some(r => r.platform_id === p.id)
}
// 平台当前是否可预约:
//  - owner(domain owner) 暂时不受预分配限制(2026-09-28): 恒可约
//  - 其余角色: 空闲(idle)平台随时可约 + 有团队信息(已预分配)才能约 (2026-10-01: 空闲=真正空闲, 可预约)
function canReserveThisPlatform(p) {
  if (isOwner.value) return true
  return p.status === 'idle' || platformHasTeamInfo(p)
}
async function loadDayAlloc() {
  try { dayAllocCache.value = await fetch('/api/teams/day-allocations').then(r => r.json()) } catch (e) { dayAllocCache.value = [] }
}

// ---- 用户管理 ----
const allUsers = ref([])
const showAddUserDialog = ref(false)
const addingUser = ref(false)
const addUserForm = ref({ name: '', password: '', display_name: '', role: 'owner' })

// ---- 编辑用户 ----
const showEditUserDialog = ref(false)
const editingUser = ref(false)
const editUserForm = ref({ name: '', password: '', display_name: '', role: 'owner' })

function showEditUser(row) {
  editUserForm.value = { name: row.name, password: '', display_name: row.display_name, role: row.role }
  showEditUserDialog.value = true
}

async function handleEditUser() {
  const f = editUserForm.value
  editingUser.value = true
  try {
    await api.put(`/users/${f.name}`, { display_name: f.display_name, role: f.role, password: f.password || undefined })
    ElMessage.success(`用户 ${f.display_name} 已更新`)
    showEditUserDialog.value = false
    await loadUsers()
  } catch(e) {
    ElMessage.error('更新失败：' + (e.response?.data?.error || e.message))
  } finally {
    editingUser.value = false
  }
}

async function loadUsers() {
  try {
    const res = await api.get('/users')
    allUsers.value = res.data.users || []
  } catch(e) { /* ignore */ }
}

async function handleAddUser() {
  const f = addUserForm.value
  if (!f.name || !f.password) {
    ElMessage.warning('登录名和密码不能为空')
    return
  }
  addingUser.value = true
  try {
    await api.post('/users', { name: f.name, password: f.password, display_name: f.display_name || f.name, role: f.role })
    ElMessage.success(`用户 ${f.display_name || f.name} 已添加`)
    showAddUserDialog.value = false
    addUserForm.value = { name: '', password: '', display_name: '', role: 'owner' }
    await loadUsers()
  } catch(e) {
    ElMessage.error('添加失败：' + (e.response?.data?.error || e.message))
  } finally {
    addingUser.value = false
  }
}

async function handleDeleteUser(row) {
  if (row.name === 'admin') {
    ElMessage.warning('不能删除管理员账号')
    return
  }
  try {
    await ElMessageBox.confirm(`确定删除用户 ${row.display_name || row.name}？`, '确认', { type: 'warning' })
    await api.delete(`/users/${row.name}`)
    ElMessage.success(`用户 ${row.display_name || row.name} 已删除`)
    await loadUsers()
  } catch(e) {
    if (e !== 'cancel') ElMessage.error('删除失败')
  }
}

/** 按项目 + Socket 数字排序 */
const sortedPlatforms = computed(() => {
  return [...platforms.value]
    .filter(p => (p.project || '') === currentProject.value)
    .sort((a, b) => {
    const na = parseInt((a.label || a.id || '').replace(/.*?Socket/gi, '').replace(/[^0-9]/g, '') || '0')
    const nb = parseInt((b.label || b.id || '').replace(/.*?Socket/gi, '').replace(/[^0-9]/g, '') || '0')
    return na - nb
  })
})

async function handleTypeChange(row, val) {
  try {
    const res = await fetch('/api/platforms/' + row.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: val })
    })
    if (!res.ok) throw new Error((await res.json()).error)
  } catch(e) { console.error(e) }
}

async function handleLocationChange(row, val) {
  row.location = val
  try {
    const { updatePlatformConfig } = await import('@/api')
    await updatePlatformConfig(row.id, row.config || {}, val)
  } catch(e) { console.error(e) }
}

const detailVisible = ref(false)
const detailPlatform = ref(null)
const detailConfig = ref({})
const detailChips = ref([])
const detailReservations = ref([])
const detailLogs = ref([])

const configVisible = ref(false)
const configPlatform = ref(null)
const configSaving = ref(false)
const configForm = ref({ ip: '', location: '', cpu: '', memory: '', disk: '', os: '', remark: '' })

const reserveVisible = ref(false)
const reservePlatformRef = ref(null)
const reserving = ref(false)
const reserveForm = ref({ teamId: '', owner: '', purpose: '', mode: 'hourly', hours: 24 })

// 日期格式化：本地 YYYY-MM-DD HH:MM:SS（与后端 datetime('now','localtime') 同格式）
function fmtLocalDT(d) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
// 按小时预约的到期时间预览
const reserveEndPreview = computed(() => {
  if (reserveForm.value.mode !== 'hourly') return ''
  const h = Number(reserveForm.value.hours) || 0
  return fmtLocalDT(new Date(Date.now() + h * 3600 * 1000)).slice(0, 16)
})

const chipDialogVisible = ref(false)
const chipPlatformLabel = ref('')
const chipSaving = ref(false)
const chipForm = ref({ slot: '', serial: '', type: '', status: 'idle', remark: '' })
const chipEditId = ref(null)
const chipPlatformId = ref('')

// ---- 预分配团队编辑（管理员） ----
const teamAllocVisible = ref(false)
const teamAllocPlatformId = ref('')
const teamAllocSelected = ref([])
const teamAllocSaving = ref(false)

function showTeamAllocEdit(row) {
  teamAllocPlatformId.value = row.id
  teamAllocSelected.value = (row.allocatedTeams || []).map(t => t.team_id)
  teamAllocVisible.value = true
}

async function saveTeamAlloc() {
  teamAllocSaving.value = true
  try {
    const { allocatePlatformTeams } = await import('@/api')
    await allocatePlatformTeams(teamAllocPlatformId.value, teamAllocSelected.value)
    ElMessage.success('预分配团队已更新')
    teamAllocVisible.value = false
    await loadData()
  } catch(e) {
    ElMessage.error('保存失败：' + (e.response?.data?.error || e.message))
  } finally {
    teamAllocSaving.value = false
  }
}

const stageTagType = computed(() => {
  const map = { 'BU': 'danger', 'FE': 'warning', 'FST': 'primary', 'PVT': 'success' }
  return map[currentStage.value] || 'info'
})

function statusLabel(st) {
  const map = { idle: '空闲', in_use: '使用中', maintenance: '维护中' }
  return map[st] || st
}

// 平台类型: socket / solder_down / oam（OAM 板卡）
const PLATFORM_TYPE_LABEL = { socket: 'Socket', solder_down: 'Solder Down', oam: 'OAM' }
const PLATFORM_TYPE_TAG = { socket: 'primary', solder_down: 'warning', oam: 'success' }
function typeLabel(t) { return PLATFORM_TYPE_LABEL[t] || 'Solder Down' }
function typeTagType(t) { return PLATFORM_TYPE_TAG[t] || 'warning' }

async function loadData() {
  try {
    loadDayAlloc()
    const res = await getPlatforms()
    platforms.value = (res.data.platforms || []).map(p => ({
      ...p,
      _os_ip: p.config?.ip || '',
      _os: p.config?.os || '',
      _os_user: p.config?.os_user || '',
      _os_pass: p.config?.os_pass || '',
      _bmc_ip: p.config?.bmc_ip || '',
      _bmc_user: p.config?.bmc_user || '',
      _bmc_pass: p.config?.bmc_pass || '',
      _jtag_box: p.config?.jtag_box || '',
      _jtag_ip: p.config?.jtag_ip || '',
      _jtag_connected: !!(p.config?.jtag_box),
      _editing: false,
      _type: p.type || 'socket',
      _location: p.location || '',
      _asic_id: (p.chips || []).filter(function(c) { return c.platform_id === p.id; }).map(function(c) { return c.asic_id; })[0] || '',
      _motherboard: p.config?.motherboard || p.config?.cpu || '',
      _boundChips: (p.chips || []).filter(function(c) { return c.platform_id === p.id; }),
    }))
    currentStage.value = res.data.currentStage || ''
  } catch(e) {
    ElMessage.error('加载失败')
  }
}

// 一键获取当前项目所有平台 ASIC ID（仅 admin）
const batchFetching = ref(false)
const asicBatchVisible = ref(false)
const asicBatchResults = ref([])
const asicBatchProject = ref('')
const asicBatchElapsed = ref(0)
const asicBatchSuccess = computed(() => asicBatchResults.value.filter(r => r.ok))
const asicBatchFail = computed(() => asicBatchResults.value.filter(r => !r.ok && !r.skipped))
const asicBatchSkipped = computed(() => asicBatchResults.value.filter(r => r.skipped))
async function fetchAllAsic() {
  if (!isAdmin.value) return
  const proj = currentProject.value
  const total = sortedPlatforms.value.filter(p => p.status !== 'maintenance').length
  try {
    await ElMessageBox.confirm(
      `将对项目「${proj}」的 ${total} 台非维护平台依次 SSH 获取 ASIC ID（维护中的平台自动跳过；已有 br_debug 的直接运行，没有的会 clone 并编译，可能耗时较久），获取结果会逐台写回并列出成功/失败原因。确认继续？`,
      '一键获取所有 ASIC ID',
      { confirmButtonText: '开始获取', cancelButtonText: '取消', type: 'warning' }
    )
  } catch (e) { return }
  batchFetching.value = true
  try {
    const res = await fetchAllPlatformAsic(proj)
    const data = res.data || {}
    if (!data.success) {
      ElMessage.error('批量获取失败：' + (data.error || '未知错误'))
      return
    }
    asicBatchProject.value = data.project || proj
    asicBatchElapsed.value = data.elapsedSec || 0
    asicBatchResults.value = data.results || []
    asicBatchVisible.value = true
    ElMessage[data.failCount ? 'warning' : 'success'](`共 ${data.total} 台：成功 ${data.successCount} 台，失败 ${data.failCount} 台` + (data.skippedCount ? `，跳过 ${data.skippedCount} 台（维护中）` : ''))
    await loadData()
  } catch (e) {
    ElMessage.error('批量获取失败：' + (e.response?.data?.error || e.message))
  } finally {
    batchFetching.value = false
  }
}

// 获取 ASIC ID（admin / Domain Owner）：后端 SSH 平台 OS → 同步/编译 br_debug → gpu_debugger 取值 → 写回平台
async function fetchAsicId(row) {
  if (!canManageReservations.value) return
  const ip = row.config?.ip || row._os_ip || '未配置'
  try {
    await ElMessageBox.confirm(
      `将通过 SSH 登录 ${row.label} 的 OS IP（${ip}），同步并编译 br_debug，再运行 gpu_debugger 获取 ASIC ID，首次编译可能需要几分钟。获取成功后会写回该平台的 ASIC ID。确认继续？`,
      '获取 ASIC ID',
      { confirmButtonText: '开始获取', cancelButtonText: '取消', type: 'warning' }
    )
  } catch (e) { return }
  row._fetchingAsic = true
  try {
    const res = await fetchPlatformAsic(row.id)
    const data = res.data || {}
    if (data.success) {
      ElMessage.success(`${row.label} 获取成功，ASIC ID: ${data.asicId}（已写回平台）`)
      await loadData()
    } else {
      ElMessage.error('获取失败：' + (data.error || '未知错误'))
    }
  } catch (e) {
    ElMessage.error('获取失败：' + (e.response?.data?.error || e.message))
  } finally {
    row._fetchingAsic = false
  }
}

let _saveTimers = {}
function saveConfigField(row, field, value) {
  // 防抖：500ms 后保存
  if (_saveTimers[row.id]) clearTimeout(_saveTimers[row.id])
  _saveTimers[row.id] = setTimeout(async () => {
    const cfg = { ...(row.config || {}) }
    cfg[field] = value
    try {
      const { updatePlatformConfig } = await import('@/api')
      await updatePlatformConfig(row.id, cfg)
    } catch(e) {
      console.error('save config field failed:', e)
    }
  }, 500)
}

function startPlatformEdit(row) {
  row._editing = true
  // 保存当前值以便取消时恢复
  row._saved = {
    _os_ip: row._os_ip,
    _os: row._os,
    _os_user: row._os_user,
    _os_pass: row._os_pass,
    _bmc_ip: row._bmc_ip,
    _bmc_user: row._bmc_user,
    _bmc_pass: row._bmc_pass,
    _jtag_connected: row._jtag_connected,
    _jtag_box: row._jtag_box,
    _jtag_ip: row._jtag_ip,
    _motherboard: row._motherboard,
  }
}

async function savePlatformEdit(row) {
  const cfg = { ...(row.config || {}) }
  cfg.ip = row._os_ip
  cfg.os = row._os
  cfg.os_user = row._os_user
  cfg.os_pass = row._os_pass
  cfg.bmc_ip = row._bmc_ip
  cfg.bmc_user = row._bmc_user
  cfg.bmc_pass = row._bmc_pass
  cfg.jtag_box = row._jtag_connected ? (row._jtag_box || '') : ''
  cfg.jtag_ip = row._jtag_connected ? (row._jtag_ip || '') : ''
  cfg.motherboard = row._motherboard
  try {
    // 保存 config
    await updatePlatformConfig(row.id, cfg)
    // 保存 type 和 location
    await fetch('/api/platforms/' + row.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: row._type, location: row._location })
    })
    // 芯片绑定：如果 ASIC ID 变了，解除旧芯片绑定并绑定新芯片
    const oldAsicId = (row._boundChips || []).map(function(c) { return c.asic_id; })[0] || ''
    const newAsicId = row._asic_id || ''
    console.log('[savePlatformEdit]', row.id, 'oldAsicId:', oldAsicId, 'newAsicId:', newAsicId)
    // 2026-10-01: 只要 ASIC ID 变化即同步绑定位(含"清空 ASIC = 解绑")——原 `if(newAsicId && ...)` 对空值不触发,
    // 导致 BU13 等平台芯片绑定无法清空分配到其他平台。改为无空值分支比较。
    if (newAsicId !== oldAsicId) {
      // 把之前绑定的芯片解除（如果有）——清空 ASIC 时 oldAsicId 非空 → 解绑
      if (oldAsicId) {
        await fetch('/api/chips/by-asic/' + encodeURIComponent(oldAsicId) + '/bind', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ platformId: null })
        })
      }
      // 绑定新芯片到当前平台（若选择了新 ASIC）
      if (newAsicId) {
        await fetch('/api/chips/by-asic/' + encodeURIComponent(newAsicId) + '/bind', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ platformId: row.id })
        })
      }
    }
    row.config = cfg
    row.type = row._type
    row.location = row._location
    // 更新芯片绑定显示状态
    if (newAsicId !== oldAsicId) {
      row._asic_id = newAsicId
      row._boundChips = newAsicId ? [{ asic_id: newAsicId, platform_id: row.id }] : []
    }
    row._editing = false
    ElMessage.success('配置已保存')
  } catch(e) {
    ElMessage.error('保存失败：' + (e.response?.data?.error || e.message || '未知错误'))
  }
}

function cancelPlatformEdit(row) {
  if (row._saved) {
    Object.assign(row, row._saved)
  }
  row._type = row.type || 'socket'
  row._location = row.location || ''
  row._asic_id = (row.chips || []).filter(function(c) { return c.platform_id === row.id; }).map(function(c) { return c.asic_id; })[0] || ''
  row._motherboard = row.config?.motherboard || row.config?.cpu || ''
  row._editing = false
}

function startJtagEdit(row) {
  row._jtag_editing = true
  row._jtag_connected = !!(row.config?.jtag_box)
  row._jtag_box_saved = row._jtag_box
  row._jtag_ip_saved = row._jtag_ip
}

async function saveJtagEdit(row) {
  const cfg = { ...(row.config || {}) }
  cfg.jtag_box = row._jtag_connected ? (row._jtag_box || '') : ''
  cfg.jtag_ip = row._jtag_connected ? (row._jtag_ip || '') : ''
  try {
    const { updatePlatformConfig } = await import('@/api')
    await updatePlatformConfig(row.id, cfg)
    row.config.jtag_box = cfg.jtag_box
    row.config.jtag_ip = cfg.jtag_ip
    row._jtag_editing = false
    ElMessage.success('JTAG 信息已保存')
  } catch(e) {
    ElMessage.error('保存失败')
  }
}

function cancelJtagEdit(row) {
  row._jtag_box = row._jtag_box_saved || ''
  row._jtag_ip = row._jtag_ip_saved || ''
  row._jtag_editing = false
}

async function loadTeams() {
  try {
    const { getOverview } = await import('@/api')
    const res = await getOverview()
    teams.value = res.data.teams || []
  } catch(e) {}
}

async function showDetail(row) {
  detailPlatform.value = row
  detailConfig.value = row.config || {}
  detailChips.value = []
  detailReservations.value = []
  detailLogs.value = []
  detailVisible.value = true
  try {
    const res = await getPlatformDetail(row.id)
    const d = res.data
    detailConfig.value = d.config || {}
    detailChips.value = d.chips || []
    detailReservations.value = d.reservations || []
    detailLogs.value = d.logs || []
  } catch(e) {
    ElMessage.error('加载详情失败')
  }
}

function showConfigEdit(row) {
  configPlatform.value = row
  const c = row.config || {}
  configForm.value = {
    ip: c.ip || '',
    location: row.location || '',
    cpu: c.cpu || c.motherboard || '',
    memory: c.memory || '',
    disk: c.disk || '',
    os: c.os || '',
    remark: c.remark || ''
  }
  configVisible.value = true
}

async function saveConfig() {
  configSaving.value = true
  try {
    const cfg = {
      ip: configForm.value.ip,
      cpu: configForm.value.cpu,
      memory: configForm.value.memory,
      disk: configForm.value.disk,
      os: configForm.value.os,
      remark: configForm.value.remark
    }
    // Save config to platforms table and location
    await updatePlatformConfig(configPlatform.value.id, cfg, configForm.value.location)
    // Update location separately
    await updatePlatformStatus(configPlatform.value.id, configPlatform.value.status, 'Config updated')

    ElMessage.success('配置已保存')
    configVisible.value = false
    await loadData()
    // Refresh detail if open
    if (detailVisible.value && detailPlatform.value?.id === configPlatform.value.id) {
      await showDetail(detailPlatform.value)
    }
  } catch(e) {
    ElMessage.error('保存失败')
  } finally {
    configSaving.value = false
  }
}

async function changeStatus(id, status) {
  try {
    await updatePlatformStatus(id, status, `Manual set to ${status}`)
    ElMessage.success('状态已更新')
    await loadData()
  } catch(e) {
    ElMessage.error('更新失败')
  }
}

/** 平台列的状态下拉变更 */
async function handleStatusChange(row, newStatus) {
  if (!row) return
  // 如果改为使用中，弹出对话框填写团队和负责人
  if (newStatus === 'in_use') {
    reservePlatformRef.value = row
    reserveForm.value = { teamId: '', owner: '', purpose: '', mode: 'hourly', hours: 24 }
    reserveVisible.value = true
    // 重置下拉框回原值（等待弹窗确认后真正修改）
    row._statusLoading = false
    return
  }
  row._statusLoading = true
  try {
    await updatePlatformStatus(row.id, newStatus, `Status changed to ${newStatus}`)
    ElMessage.success(`已设为${statusLabel(newStatus)}`)
    await loadData()
  } catch(e) {
    ElMessage.error('变更失败：' + (e.response?.data?.error || e.message))
    await loadData()
  } finally {
    row._statusLoading = false
  }
}

function showQuickReserve(row) {
  reservePlatformRef.value = row
  // 从 localStorage 获取当前登录用户
  let userName = ''
  try {
    const u = JSON.parse(localStorage.getItem('hw_reservation_user') || '{}')
    userName = u.display_name || u.name || ''
  } catch(e) {}
  reserveForm.value = { teamId: '', owner: userName, purpose: '', mode: 'hourly', hours: 24 }
  // owner: 自动锁定本团队(用户名=团队ID)
  if (isOwner.value) {
    try {
      const u = JSON.parse(localStorage.getItem('hw_reservation_user') || '{}')
      if (u && u.name) reserveForm.value.teamId = u.name
    } catch(e) {}
  }
  reserveVisible.value = true
}

let _copyFromPlatform = null
const copyDialogVisible = ref(false)
const _copyPlatforms = ref([])

/** 选择复制来源后，输入新平台名 */
async function handleCopySelect(source) {
  _copyFromPlatform = source
  copyDialogVisible.value = false
  ElMessageBox.prompt('请输入新平台名称', '新建平台', {
    confirmButtonText: '创建',
    cancelButtonText: '取消'
  }).then(async ({ value: newId }) => {
    if (platforms.value.find(p => p.id === newId)) {
      ElMessage.error('该平台已存在')
      return
    }
    try {
      const project = localStorage.getItem('hw_reservation_project') || ''
      const cfg = _copyFromPlatform.config || {}
      await api.post('/platforms', {
        id: newId, label: newId, project,
        config: cfg,
        location: _copyFromPlatform.location || ''
      })
      ElMessage.success(`平台 ${newId} 已创建（复制自 ${_copyFromPlatform.id}）`)
      await loadData()
    } catch(e) {
      ElMessage.error('创建失败：' + (e.response?.data?.error || e.message))
    }
  }).catch(() => {})
}

/** 删除平台 */
async function handleDeletePlatform(row) {
  if (!row) return
  try {
    await ElMessageBox.confirm(`确定删除平台 ${row.label}？此操作不可恢复。`, '确认删除', {
      confirmButtonText: '确定删除',
      cancelButtonText: '取消',
      type: 'warning'
    })
    await api.delete(`/platforms/${row.id}`)
    ElMessage.success(`平台 ${row.label} 已删除`)
    await loadData()
  } catch(e) {
    if (e !== 'cancel') ElMessage.error('删除失败：' + (e.response?.data?.error || e.message))
  }
}

async function handleNewPlatform(cmd) {
  if (cmd === 'new') {
    // 新建平台：弹出输入框
    ElMessageBox.prompt('请输入新平台名称', '新建平台', {
      confirmButtonText: '创建',
      cancelButtonText: '取消'
    }).then(async ({ value }) => {
      if (platforms.value.find(p => p.id === value)) {
        ElMessage.error('该平台已存在')
        return
      }
      try {
        const project = localStorage.getItem('hw_reservation_project') || ''
        await api.post('/platforms', { id: value, label: value, project })
        ElMessage.success(`平台 ${value} 已创建`)
        await loadData()
      } catch(e) {
        ElMessage.error('创建失败：' + (e.response?.data?.error || e.message))
      }
    })
  } else if (cmd === 'copy') {
    // 从已有平台复制：打开对话框，显示所有平台列表供选择
    _copyPlatforms.value = platforms.value.filter(p => p.status === 'idle')
    if (!_copyPlatforms.value.length) {
      ElMessage.warning('没有可复制的空闲平台')
      return
    }
    copyDialogVisible.value = true
  }
}

async function doReserve() {
  if (!reserveForm.value.teamId) {
    ElMessage.warning('请选择团队')
    return
  }
  reserving.value = true
  try {
    let reserveEndAt = null
    if (reserveForm.value.mode === 'hourly') {
      const h = Number(reserveForm.value.hours) || 0
      reserveEndAt = fmtLocalDT(new Date(Date.now() + h * 3600 * 1000))
    } else {
      if (!(reserveForm.value.purpose || '').trim()) {
        ElMessage.warning('长期预约必须填写理由')
        return
      }
    }
    await reservePlatform(reserveForm.value.teamId, reservePlatformRef.value.id, reserveForm.value.purpose, reserveForm.value.owner, reserveEndAt)
    // 如果状态是使用中，同时更新平台状态
    if (reservePlatformRef.value) {
      await updatePlatformStatus(reservePlatformRef.value.id, 'in_use', `预约 - ${reserveForm.value.owner || ''} ${reserveForm.value.purpose || ''}`)
    }
    ElMessage.success(reserveEndAt ? `预约成功，${reserveForm.value.hours}小时后到期自动释放` : '预约成功，长期预约，平台已设为使用中')
    reserveVisible.value = false
    await loadData()
    if (detailVisible.value && detailPlatform.value?.id === reservePlatformRef.value.id) {
      await showDetail(detailPlatform.value)
    }
  } catch(e) {
    ElMessage.error('预约失败：' + (e.response?.data?.error || e.message))
  } finally {
    reserving.value = false
  }
}

function addChipForPlatform(platformId) {
  chipPlatformId.value = platformId
  chipPlatformLabel.value = detailPlatform.value?.label || ''
  chipEditId.value = null
  chipForm.value = { slot: '', serial: '', type: '', status: 'idle', remark: '' }
  chipDialogVisible.value = true
}

function editChipInDetail(row) {
  chipPlatformId.value = row.platform_id
  chipPlatformLabel.value = detailPlatform.value?.label || ''
  chipEditId.value = row.id
  chipForm.value = {
    slot: row.slot,
    serial: row.serial,
    type: row.type,
    status: row.status,
    remark: row.remark
  }
  chipDialogVisible.value = true
}

async function saveChipInDetail() {
  chipSaving.value = true
  try {
    if (chipEditId.value) {
      await updateChip(chipEditId.value, chipForm.value)
      ElMessage.success('芯片已更新')
    } else {
      await createChip({ platformId: chipPlatformId.value, ...chipForm.value })
      ElMessage.success('芯片已添加')
    }
    chipDialogVisible.value = false
    if (detailVisible.value && detailPlatform.value) {
      const res = await getPlatformDetail(detailPlatform.value.id)
      detailChips.value = res.data.chips || []
    }
  } catch(e) {
    ElMessage.error('操作失败：' + (e.response?.data?.error || e.message))
  } finally {
    chipSaving.value = false
  }
}

async function delChipInDetail(row) {
  try {
    await ElMessageBox.confirm(`确定删除芯片 ${row.serial || '#'+row.id} ？`, '确认')
    await deleteChip(row.id)
    ElMessage.success('已删除')
    if (detailVisible.value && detailPlatform.value) {
      const res = await getPlatformDetail(detailPlatform.value.id)
      detailChips.value = res.data.chips || []
    }
  } catch(e) {
    if (e !== 'cancel') ElMessage.error('删除失败')
  }
}

/** SSH 连接设置帮助 */
const sshHelpVisible = ref(false)
function showSshHelp() { sshHelpVisible.value = true }
function downloadSshSetup() {
  // 走 API 下载，触发浏览器下载 .bat
  window.open('/api/ssh-mobaxterm-setup.bat', '_blank')
}

/** 剪贴板回退方案（非 https 环境 navigator.clipboard 不可用） */
function fallbackCopy(text) {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try { document.execCommand('copy') } catch(e) {}
  document.body.removeChild(ta)
}

/** 复制到剪贴板（clipboard API 优先，非 https 环境回退 execCommand），成功后提示 */
function copyText(text, msg) {
  const done = () => ElMessage.success(msg || `已复制: ${text}`)
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => {
      fallbackCopy(text); done()
    })
  } else {
    fallbackCopy(text)
    done()
  }
}

/** 复制菜单分发：moba = MobaXterm 链接（含密码），ssh = 纯命令 */
function handleCopyCmd(cmd, row) {
  if (cmd === 'moba') copyMobaLink(row)
  else copySshCmd(row)
}

/** 点击 IP：复制完整 SSH 命令 `ssh user@ip`（如 ssh user@10.0.0.11），粘贴到 MobaXterm 快速连接 / 终端直接发起连接 */
function copyUserIp(cfg) {
  const c = cfg?.value || cfg || {}
  const user = c.os_user || 'root'
  const ip = c.ip
  if (!ip) return ElMessage.warning('该平台没有 IP')
  copyText(`ssh ${user}@${ip}`)
}

/** 复制 MobaXterm 快速链接（含密码）：ssh://user:pass@ip → 粘贴到 MobaXterm 快速连接/会话即可 */
function copyMobaLink(row) {
  const user = row.config?.os_user || 'root'
  const pass = row.config?.os_pass || ''
  const ip = row.config?.ip
  if (!ip) return ElMessage.warning('该平台没有 IP')
  const url = `ssh://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${ip}`
  copyText(url, `已复制 MobaXterm 链接: ${url}`)
}

/** 复制 SSH 连接命令到剪贴板（MobaXterm / 终端直接粘贴） */
function copySshCmd(row) {
  const user = row.config?.os_user || 'root'
  const ip = row.config?.ip
  if (!ip) return ElMessage.warning('该平台没有 IP')
  copyText(`ssh ${user}@${ip}`)
}

onMounted(() => {
  loadData()
  loadTeams()
  loadUsers()
})

// 监听项目切换事件
if (typeof window !== 'undefined') {
  window.addEventListener('project-changed', () => { loadData() })
}
</script>

<style scoped>
.status-select-idle :deep(.el-select__wrapper) { background: #67C23A; }
.status-select-idle :deep(.el-select__wrapper .el-select__selected-item) { color: #fff; }
.status-select-in_use :deep(.el-select__wrapper) { background: #E6A23C; }
.status-select-in_use :deep(.el-select__wrapper .el-select__selected-item) { color: #fff; }
.status-select-maintenance :deep(.el-select__wrapper) { background: #909399; }
.status-select-maintenance :deep(.el-select__wrapper .el-select__selected-item) { color: #fff; }
.ssh-link {
  font-family: monospace;
  color: #409EFF;
  text-decoration: underline;
  cursor: pointer;
}
.ssh-link:hover { color: #79bbff; }
</style>