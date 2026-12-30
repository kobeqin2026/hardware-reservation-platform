import axios from 'axios'

const api = axios.create({
  baseURL: '/api',
  timeout: 10000
})

export function getOverview() {
  return api.get('/reservations/overview')
}

export function getStats(params) {
  return api.get('/dashboard/stats', { params })
}

export function getStages() {
  return api.get('/stages')
}

export function updateStage(id, data) {
  return api.put(`/stages/${id}`, data)
}

export function switchStage(stageId) {
  return api.post('/stages/switch', { stageId })
}

export function getTeamAllocations(teamId) {
  return api.get(`/teams/${teamId}/allocations`)
}

export function getStageOverview() {
  return api.get('/teams/stage-overview')
}

export function getProjects(role) {
  return api.get('/projects', { params: role ? { role } : {} })
}

export function createProject(project) {
  return api.post('/projects', { project })
}

export function copyProject(fromProject, toProject) {
  return api.post('/projects/copy', { fromProject, toProject })
}

export function deleteProject(project) {
  return api.delete(`/projects/${encodeURIComponent(project)}`)
}

export function getPlatforms() {
  return api.get('/platforms')
}

export function getPlatformDetail(id) {
  return api.get(`/platforms/${id}`)
}

export function updatePlatformStatus(id, status, detail) {
  return api.patch(`/platforms/${id}/status`, { status, detail })
}

export function updatePlatformConfig(id, config, location) {
  return api.patch(`/platforms/${id}/config`, { config, location })
}

export function allocatePlatformTeams(id, teamIds) {
  return api.put(`/platforms/${id}/allocate-teams`, { teamIds })
}

// 获取平台 ASIC ID：后台 SSH 平台 OS IP → 同步并编译 br_debug → gpu_debugger 取值 → 写回平台（耗时可达数分钟，单独放宽超时）
// 一键获取当前项目所有平台 ASIC ID（仅 admin；后台并发 SSH，耗时可能较长，超时放宽到 1 小时）
export function fetchAllPlatformAsic(project) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user') || '{}')
  return api.post('/platforms/fetch-asic-all', { isAdmin: user.role === 'admin', project }, { timeout: 3600000 })
}

export function fetchPlatformAsic(id) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user') || '{}')
  return api.post(`/platforms/${id}/fetch-asic`,
    { isAdmin: user.role === 'admin', isOwner: user.role === 'owner' },
    { timeout: 1200000 })
}

export function reservePlatform(teamId, platformId, purpose, owner, reserveEndAt) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user')||'{}')
  return api.post('/reservations/reserve', { teamId, platformId, purpose, owner, isAdmin: user.role === 'admin', isOwner: user.role === 'owner', reserveEndAt: reserveEndAt || null })
}

export function releaseReservation(reservationId) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user')||'{}')
  return api.post('/reservations/release', { reservationId, isAdmin: user.role === 'admin', teamId: user.name })
}

export function queueReservation(teamId, platformId, purpose, owner, reserveEndAt) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user')||'{}')
  return api.post('/reservations/queue', { teamId, platformId, purpose, owner, isAdmin: user.role === 'admin', isOwner: user.role === 'owner', reserveEndAt: reserveEndAt || null })
}

export function unqueueReservation(reservationId) {
  const user = JSON.parse(localStorage.getItem('hw_reservation_user')||'{}')
  return api.post('/reservations/unqueue', { reservationId, isAdmin: user.role === 'admin', teamId: user.name })
}

export function getLogs(params) {
  return api.get('/reservations/logs', { params })
}

// ---- 平台真实使用状态（SSH 探针，当前只盯 BU10）----
export function getUsageWatch(project) {
  return api.get('/usage/watch', { params: project ? { project } : {}, timeout: 30000 })
}

export function setPlatformTags(platformId, tags) {
  return api.patch('/platforms/' + encodeURIComponent(platformId) + '/tags', { tags })
}

export function getJtagBoxes() {
  return api.get('/usage/jtag-boxes')
}

export function setUsageJtag(platformId, payload) {
  return api.post('/usage/jtag/' + encodeURIComponent(platformId), payload || {})
}

export function getReservationHistory(project) {
  return api.get('/reservations/history', { params: { project } })
}

export function login(name, password) {
  return api.post('/users/login', { name, password })
}

export function getStageComparison() {
  return api.get('/dashboard/stage-comparison')
}

// ---- Chip API ----
export function getChips(platformId) {
  return api.get('/chips', { params: { platformId } })
}

export function getAllChips() {
  return api.get('/chips')
}

export function getChipDetail(id) {
  return api.get(`/chips/${id}`)
}

export function createChip(data) {
  return api.post('/chips', data)
}

export function updateChip(id, data) {
  return api.put(`/chips/${id}`, data)
}

export function deleteChip(id) {
  return api.delete(`/chips/${id}`)
}

export default api