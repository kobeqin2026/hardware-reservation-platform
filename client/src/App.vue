<template>
  <el-container class="app-container" v-if="currentUser && projectSelected">
    <!-- 侧边栏 -->
    <el-aside width="220px" class="app-aside">
      <div class="logo-area">
        <h2 class="logo-title">硬件资源平台</h2>
        <p class="logo-subtitle">Hardware Reservation</p>
      </div>
      <el-menu
        :default-active="route.path"
        router
        class="side-menu"
        background-color="#001529"
        text-color="#ffffffb3"
        active-text-color="#fff"
      >
        <el-menu-item index="/">
          <el-icon><Monitor /></el-icon>
          <span>总览看板</span>
        </el-menu-item>
        <el-menu-item index="/platforms">
          <el-icon><Connection /></el-icon>
          <span>平台列表</span>
        </el-menu-item>
        <el-menu-item index="/chips">
          <el-icon><Cpu /></el-icon>
          <span>芯片信息</span>
        </el-menu-item>
        <el-menu-item index="/teams">
          <el-icon><UserFilled /></el-icon>
          <span>团队分配</span>
        </el-menu-item>
        <el-menu-item index="/stage-plan">
          <el-icon><Calendar /></el-icon>
          <span>阶段规划</span>
        </el-menu-item>
        <el-menu-item index="/logs">
          <el-icon><List /></el-icon>
          <span>操作日志</span>
        </el-menu-item>
      </el-menu>
      <div class="version-bar">v1.5.0</div>
    </el-aside>

    <el-container>
      <!-- 顶部 -->
      <el-header class="app-header">
        <div class="header-left" v-if="route.path !== '/teams' && route.path !== '/platforms' && route.path !== '/chips'">
          <span style="font-size:13px;color:#909399;margin-right:6px;">项目</span>
          <el-select v-model="currentProject" size="small" style="width:140px;" @change="handleProjectSwitch">
            <el-option v-for="p in allProjects" :key="p" :label="p" :value="p" />
          </el-select>
          <el-button v-if="currentUser.role === 'admin'" size="small" text type="primary" @click="showNewProjectDialog = true" style="margin-left:6px;">
            + 新建
          </el-button>
          <el-button v-if="currentUser.role === 'admin' && allProjects.length > 1" size="small" text type="danger" @click="handleDeleteProject">
            删除
          </el-button>
        </div>
        <div class="header-right">
          <span style="font-size:12px;color:#999;margin-right:12px;">{{ currentUser.name }}</span>
          <el-button text @click="handleLogout" style="color:#F56C6C;">退出</el-button>
          <el-button text @click="refreshAll" :icon="Refresh" :loading="refreshing">刷新</el-button>
        </div>
      </el-header>

      <!-- 主体 -->
      <el-main class="app-main">
        <router-view :key="route.fullPath" />
      </el-main>
    </el-container>
  </el-container>
  <!-- 登录后未选项目：显示项目选择 -->
  <div v-else-if="currentUser && !projectSelected" style="display:flex;align-items:center;justify-content:center;height:100vh;">
    <el-card shadow="never" style="width:420px;">
      <template #header>
        <span style="font-weight:600;font-size:16px;">选择项目</span>
      </template>
      <div v-if="allProjects.length" style="text-align:center;padding:24px 0;">
        <div style="font-size:14px;color:#8b93a7;margin-bottom:20px;">欢迎，{{ currentUser.name }}<br>请选择要进入的项目</div>
        <el-select v-model="tempProject" size="large" style="width:300px;" placeholder="选择项目">
          <el-option v-for="p in allProjects" :key="p" :label="p" :value="p" />
        </el-select>
        <div style="margin-top:16px;font-size:12px;color:#909399;">
          <el-button v-if="currentUser.role === 'admin'" text type="primary" size="small" @click="showNewProjectDialog=true">+ 创建新项目</el-button>
        </div>
      </div>
      <div v-else style="text-align:center;padding:24px 0;">
        <div style="font-size:14px;color:#8b93a7;margin-bottom:20px;">暂无项目，请先创建</div>
      </div>
      <template #footer>
        <el-button v-if="allProjects.length" type="primary" size="large" @click="confirmProject" style="width:100%;">进入项目</el-button>
      </template>
    </el-card>
  </div>
  <!-- 未登录 -->
  <div v-else style="display:flex;align-items:center;justify-content:center;height:100vh;">
    <div style="text-align:center;">
      <span style="font-size:20px;font-weight:600;color:#909399;display:block;margin-bottom:16px;">硬件资源管理平台</span>
      <el-button type="primary" size="large" @click="showLogin = true">请登录</el-button>
      <el-dialog v-model="showLogin" title="登录" width="350px" :close-on-click-modal="false">
        <el-form ref="loginFormRef" :model="loginForm" label-width="70px" @keyup.enter="doLogin">
          <el-form-item label="用户名">
            <el-input v-model="loginForm.name" placeholder="用户名" />
          </el-form-item>
          <el-form-item label="密码">
            <el-input v-model="loginForm.password" type="password" placeholder="密码" />
          </el-form-item>
        </el-form>
        <template #footer>
          <el-button type="primary" @click="doLogin" :loading="logining">登录</el-button>
        </template>
      </el-dialog>
    </div>
  </div>

  <!-- 新建项目对话框 -->
  <el-dialog v-model="showNewProjectDialog" title="新建项目" width="450px">
    <el-form :model="newProjectForm" label-width="90px">
      <el-form-item label="项目名称">
        <el-input v-model="newProjectForm.name" placeholder="例如: NEW-PROJ" />
      </el-form-item>
      <el-form-item label="复制来源">
        <el-select v-model="newProjectForm.copyFrom" filterable style="width:100%" placeholder="选择一个已有项目来复制">
          <el-option label="不复制，空白新建" value="" />
          <el-option v-for="p in allProjects" :key="p" :label="p" :value="p" />
        </el-select>
      </el-form-item>
      <div v-if="newProjectForm.copyFrom" style="font-size:12px;color:#999;padding-left:90px;margin-top:-8px;">
        将从 {{ newProjectForm.copyFrom }} 复制所有平台和配置
      </div>
      <div v-else style="font-size:12px;color:#999;padding-left:90px;margin-top:-8px;">
        创建空项目，不复制任何数据
      </div>
    </el-form>
    <template #footer>
      <el-button @click="showNewProjectDialog = false">取消</el-button>
      <el-button type="primary" @click="handleCreateProject" :loading="creatingProject">创建</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { ref, computed, onMounted, provide } from 'vue'
import { useRoute } from 'vue-router'
import { Refresh, Cpu } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { getStages, login, getProjects, createProject, copyProject, deleteProject } from '@/api'

const route = useRoute()
const refreshing = ref(false)
const currentStage = ref('BU')
const stages = ref([])
const stageNames = { 'BU': 'Bring Up', 'FE': 'Feature Enable', 'FST': 'Feature Stress Test', 'PVT': 'PVT Validation' }

// ---- 登录 ----
const savedUser = localStorage.getItem('hw_reservation_user')
const currentUser = ref(savedUser ? JSON.parse(savedUser) : null)
; // —— 门户 8090 免登录跳转 (SSO): 硬件平台无服务端会话, 登录=前端 localStorage 门槛。
// 同步读取 ?user/role/display 存入 localStorage + currentUser (setup 在 mount 时执行, 保证首帧即已登录)。
(function(){
  try {
    const sp = new URLSearchParams(location.search)
    const uname = sp.get('user') || ''
    if (uname) {
      const usr = { name: uname, role: sp.get('role') || 'owner', display_name: sp.get('display') || uname }
      localStorage.setItem('hw_reservation_user', JSON.stringify(usr))
      currentUser.value = usr
    }
  } catch (e) {}
})()
const showLogin = ref(false)
const logining = ref(false)
const loginForm = ref({ name: '', password: '' })

async function doLogin() {
  if (!loginForm.value.name || !loginForm.value.password) {
    ElMessage.warning('请输入用户名和密码')
    return
  }
  logining.value = true
  try {
    const res = await login(loginForm.value.name, loginForm.value.password)
    const user = res.data.user
    currentUser.value = { name: user.name, role: user.role, display_name: user.display_name }
    localStorage.setItem('hw_reservation_user', JSON.stringify(currentUser.value))
    showLogin.value = false
    ElMessage.success(`欢迎，${user.display_name || user.name}`)
    loginForm.value = { name: '', password: '' }
    // 登录后加载项目列表并弹出项目选择
    await loadProjects()
    if (!projectSelected.value) {
      tempProject.value = currentProject.value
    }
  } catch(e) {
    ElMessage.error(e.response?.data?.error || '登录失败')
  } finally {
    logining.value = false
  }
}

function handleLogout() {
  currentUser.value = null
  localStorage.removeItem('hw_reservation_user')
  localStorage.removeItem('hw_reservation_project')
  projectSelected.value = false
  ElMessage.info('已退出')
}

const currentStageName = computed(() => {
  const s = stages.value.find(x => x.id === currentStage.value)
  return s ? `${s.name}` : currentStage.value
})

const stageTagType = computed(() => {
  const map = { 'BU': 'danger', 'FE': 'warning', 'FST': 'primary', 'PVT': 'success' }
  return map[currentStage.value] || 'info'
})

async function loadStage() {
  try {
    const res = await getStages()
    stages.value = res.data.stages
    currentStage.value = res.data.currentStage
  } catch(e) { console.error(e) }
}

async function refreshAll() {
  refreshing.value = true
  await loadStage()
  setTimeout(() => { refreshing.value = false }, 300)
}

// ---- 项目管理 ----
// 非 admin 角色只可见的项目白名单（运行时由 /api/config 下发，与后端 projects.js 的 env 白名单一致）
const NON_ADMIN_VISIBLE_PROJECTS = ref([])
const allProjects = ref([])
const currentProject = ref('')
const showNewProjectDialog = ref(false)
const creatingProject = ref(false)
const newProjectForm = ref({ name: '', copyFrom: '' })
const showProjectPicker = ref(false)
const tempProject = ref('')
const projectSelected = ref(false)

provide('currentProject', currentProject)

async function loadProjects() {
  try {
    const role = currentUser.value?.role || 'guest'
    const res = await getProjects(role)
    let list = res.data.projects || []
    // 兜底过滤：非 admin 只保留白名单项目（后端已按 role 过滤，这里再防一层）
    const allow = NON_ADMIN_VISIBLE_PROJECTS.value || []
    if (role !== 'admin' && allow.length) list = list.filter(p => allow.includes(p))
    allProjects.value = list
    // 确保 currentProject 在列表中
    if (!allProjects.value.includes(currentProject.value)) {
      currentProject.value = allProjects.value[0]
    }
    // 单项目自动选择
    if (allProjects.value.length === 1 && allProjects.value[0] && !projectSelected.value) {
      currentProject.value = allProjects.value[0]
      localStorage.setItem('hw_reservation_project', currentProject.value)
      projectSelected.value = true
    }
  } catch(e) { console.error(e) }
}

function handleProjectSwitch(proj) {
  currentProject.value = proj
  localStorage.setItem('hw_reservation_project', proj)
  ElMessage.info(`已切换到 ${proj} 项目`)
  // 强制所有子页面刷新数据
  window.dispatchEvent(new CustomEvent('project-changed', { detail: proj }))
}

function confirmProject() {
  if (!tempProject.value) { ElMessage.warning('请选择项目'); return }
  currentProject.value = tempProject.value
  localStorage.setItem('hw_reservation_project', tempProject.value)
  projectSelected.value = true
  ElMessage.success(`已进入 ${tempProject.value} 项目`)
}

async function handleCreateProject() {
  const name = newProjectForm.value.name.trim()
  if (!name) { ElMessage.warning('请输入项目名称'); return }
  const copyFrom = newProjectForm.value.copyFrom
  creatingProject.value = true
  try {
    await createProject(name)
    if (copyFrom) {
      ElMessage.info(`正在从 ${copyFrom} 复制平台数据...`)
      await copyProject(copyFrom, name)
      ElMessage.success(`项目 ${name} 已创建（复制自 ${copyFrom}）`)
    } else {
      ElMessage.success(`项目 ${name} 已创建（空白项目）`)
    }
    showNewProjectDialog.value = false
    newProjectForm.value = { name: '', copyFrom: '' }
    await loadProjects()
    // 自动进入新项目
    currentProject.value = name
    localStorage.setItem('hw_reservation_project', name)
    if (!projectSelected.value) {
      projectSelected.value = true
    }
    window.dispatchEvent(new CustomEvent('project-changed', { detail: name }))
  } catch(e) {
    ElMessage.error('创建失败：' + (e.response?.data?.error || e.message))
  } finally {
    creatingProject.value = false
  }
}

async function handleDeleteProject() {
  const proj = currentProject.value
  try {
    await ElMessageBox.confirm(
      `确定删除项目 ${proj}？此操作将删除该项目下的所有平台、预约记录和芯片数据，不可恢复。`,
      '确认删除项目',
      { confirmButtonText: '确定删除', cancelButtonText: '取消', type: 'warning' }
    )
    await deleteProject(proj)
    ElMessage.success(`项目 ${proj} 已删除`)
    await loadProjects()
    // 切换到第一个项目
    if (allProjects.value.length) {
      currentProject.value = allProjects.value[0]
      localStorage.setItem('hw_reservation_project', allProjects.value[0])
    }
  } catch(e) {
    if (e !== 'cancel') ElMessage.error('删除失败：' + (e.response?.data?.error || e.message))
  }
}

onMounted(async () => {
  try {
    const cfg = await fetch('/api/config').then(r => r.json())
    if (cfg && Array.isArray(cfg.nonAdminVisibleProjects)) NON_ADMIN_VISIBLE_PROJECTS.value = cfg.nonAdminVisibleProjects
  } catch (e) {}
  loadStage()
  await loadProjects()
  // 从 localStorage 恢复之前选中的项目
  const saved = localStorage.getItem('hw_reservation_project')
  if (saved && allProjects.value.includes(saved)) {
    currentProject.value = saved
    // 已选过项目且该项目还在，直接进入
    if (!projectSelected.value) {
      projectSelected.value = true
    }
  }
})
</script>

<style>
* { margin: 0; padding: 0; box-sizing: border-box; }

/* ═══ 统一深色主题 (2026-08-10) ═══ */
:root {
  --bg: #0f1420; --panel: #171d2b; --panel2: #1d2436; --border: #2a3350;
  --text: #e6e9f2; --muted: #8b93a7; --accent: #4f8cff;
  --green: #3ddc84; --red: #ff5c5c; --yellow: #ffc53d; --purple: #b57bff; --teal: #22d3ee; --orange: #ff9f43;
}
html {
  color-scheme: dark;
  background: #0f1420;
}
html.dark {
  /* Element Plus dark vars — 与统一门户令牌对齐 */
  --el-color-primary: #4f8cff;
  --el-color-primary-light-3: #6a9fff;
  --el-color-primary-light-5: #8db6ff;
  --el-color-primary-light-7: #b0ccff;
  --el-color-primary-light-8: #c2d8ff;
  --el-color-primary-light-9: #d4e3ff;
  --el-color-primary-dark-2: #3d70d6;
  --el-bg-color: #171d2b;
  --el-bg-color-page: #0f1420;
  --el-bg-color-overlay: #1d2436;
  --el-fill-color: #1d2436;
  --el-fill-color-light: #1d2436;
  --el-fill-color-lighter: #222b42;
  --el-fill-color-blank: #171d2b;
  --el-fill-color-dark: #222b42;
  --el-fill-color-darker: #2a3350;
  --el-border-color: #2a3350;
  --el-border-color-light: #2a3350;
  --el-border-color-lighter: #2a3350;
  --el-border-color-extra-light: #2a3350;
  --el-border-color-dark: #3a4570;
  --el-border-color-darker: #3a4570;
  --el-text-color-primary: #e6e9f2;
  --el-text-color-regular: #c7ccdd;
  --el-text-color-secondary: #8b93a7;
  --el-text-color-placeholder: #8b93a7;
  --el-text-color-disabled: #5a6278;
  --el-box-shadow: 0 12px 40px rgba(0,0,0,.45);
  --el-box-shadow-light: 0 8px 30px rgba(0,0,0,.35);
}
html, body, #app { height: 100%; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background: #0f1420 !important; color: #e6e9f2; }

.app-container { height: 100vh; }

.app-aside {
  background: #001529;
  overflow: hidden;
}

.logo-area {
  height: 100px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border-bottom: 1px solid rgba(255,255,255,0.08);
}

.logo-title {
  color: #fff;
  font-size: 17px;
  font-weight: 600;
  letter-spacing: 1px;
}

.logo-subtitle {
  color: rgba(255,255,255,0.45);
  font-size: 11px;
  margin-top: 4px;
}

.side-menu { border-right: none !important; }

.version-bar {
  position: fixed;
  bottom: 12px;
  left: 0;
  width: 220px;
  text-align: center;
  font-size: 11px;
  color: rgba(255,255,255,0.35);
  pointer-events: none;
  user-select: none;
}

.app-header {
  background: #171d2b;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid #2a3350;
  padding: 0 24px;
  height: 56px;
}

.app-main {
  background: #0f1420;
  padding: 16px;
  overflow-y: auto;
}
</style>