import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('随机换头像和昵称：设置卡片、手动按钮与账号选择器固定显示分离', () => {
  const settings = readFileSync(new URL('../src/components/settings/FnosForkSettings.vue', import.meta.url), 'utf8')
  const sidebar = readFileSync(new URL('../src/components/Sidebar.vue', import.meta.url), 'utf8')
  const dashboard = readFileSync(new URL('../src/views/Dashboard.vue', import.meta.url), 'utf8')

  assert.match(settings, /data-testid="fnos-auto-disguise"/)
  assert.match(settings, /\/api\/fnos\/auto-disguise/)
  assert.match(settings, /\/api\/fnos\/auto-disguise\/run/)
  assert.match(settings, /data-testid="fnos-auto-disguise-run"/)
  assert.match(settings, /intervalHours: 1/)
  assert.match(settings, /label="间隔（小时）"/)
  assert.match(settings, /minLevel: 50/)
  assert.match(settings, /maxStealRatioPercent: 20/)

  // 账号选择器优先显示用户自定义名称与固定头像，不被实时换装覆盖
  assert.match(sidebar, /const savedAvatar = String\(account\.avatar \|\| ''\)\.trim\(\)/)
  assert.match(sidebar, /if \(acc\.name\)\s+return acc\.name/)
  // 概览页继续展示实时 status.status.avatarUrl 与 status.status.name
  assert.match(dashboard, /status\.value\?\.status\?\.avatarUrl/)
  assert.match(dashboard, /status\.value\?\.status\?\.name/)
})
