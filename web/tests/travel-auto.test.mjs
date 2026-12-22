import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('川蜀纪行开关在「设置 → 活动设置」，默认开启；自动控制里不再有', () => {
  const read = rel => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
  const activity = read('components/settings/FnosForkSettings.vue')
  const form = read('components/settings/AutomationSettingsForm.vue')
  const store = read('stores/setting.ts')
  const page = read('views/Settings.vue')
  assert.match(activity, /data-testid="travel-auto"/)
  assert.match(activity, /v-model="travelAuto" label="川蜀纪行自动控制"/)
  assert.doesNotMatch(form, /data-testid="travel-auto"/)
  assert.match(store, /travelAuto: true/)
  assert.match(page, /delete payload\.travelAuto/)
})

test('川蜀纪行在活动目录里已适配，可打开详情页', () => {
  const read = rel => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
  const registry = read('components/activity/gameplays/index.ts')
  const store = read('stores/activity-center.ts')
  const center = read('views/ActivityCenter.vue')
  const detail = read('views/activity-center/ChuanshuActivityPage.vue')
  assert.match(registry, /chuanshu: \{ key: 'chuanshu'/)
  assert.match(registry, /'2026122500', '2026122501'/)
  assert.match(registry, /name\.includes\('川蜀纪行'\)/)
  assert.match(store, /gameplayKey === 'chuanshu'/)
  assert.match(center, /<ChuanshuActivityPage v-else-if="selectedActivity === 'chuanshu'"/)
  assert.doesNotMatch(detail, /等待适配/)
})

test('川蜀纪行详情页宠物旅行：手动出发、携带物品选择与自动出发配置', () => {
  const detail = readFileSync(new URL('../src/views/activity-center/ChuanshuActivityPage.vue', import.meta.url), 'utf8')
  assert.match(detail, /data-testid="travel-manual-depart"/)
  assert.match(detail, /data-testid="travel-manual-food"/)
  assert.match(detail, /data-testid="travel-manual-gear"/)
  assert.match(detail, /data-testid="travel-depart-button"/)
  assert.match(detail, /手动出发/)
  assert.match(detail, /data-testid="travel-auto-depart"/)
  assert.match(detail, /\/api\/activity-center\/chuanshu\/depart/)
  assert.match(detail, /travelDepart:/)
  assert.doesNotMatch(detail, /github\.com/i)
})

test('宠物旅行：宠物列表、手动选择宠物与优先旅行的狗', () => {
  const detail = readFileSync(new URL('../src/views/activity-center/ChuanshuActivityPage.vue', import.meta.url), 'utf8')
  assert.match(detail, /data-testid="travel-pets"/)
  assert.match(detail, /data-testid="travel-manual-pet"/)
  assert.match(detail, /data-testid="travel-auto-pet"/)
  assert.match(detail, /label="优先旅行的狗"/)
  assert.match(detail, /每 10 分钟检测一次/)
  assert.match(detail, /petId: manualPetId\.value/)
  assert.match(detail, /petId: Number\(autoPetId\.value\) \|\| 0/)
})

test('宠物旅行：休息倒计时、狗狗能力、旅游记录与同行邀请 UI', () => {
  const detail = readFileSync(new URL('../src/views/activity-center/ChuanshuActivityPage.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(detail, /心情\/属性/)
  assert.match(detail, /休息中（剩余/)
  assert.match(detail, /pet\.ability/)
  assert.match(detail, /data-testid="travel-history"/)
  assert.match(detail, /data-testid="travel-invite-section"/)
  assert.match(detail, /data-testid="travel-auto-invite"/)
  assert.match(detail, /\/api\/activity-center\/chuanshu\/invite/)
  assert.doesNotMatch(detail, /github\.com/i)
})
