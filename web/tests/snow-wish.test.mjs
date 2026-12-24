import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('雪乡围炉开关在「设置 → 活动设置」，默认开启', () => {
  const activity = readFileSync(new URL('../src/components/settings/FnosForkSettings.vue', import.meta.url), 'utf8')
  assert.match(activity, /data-testid="snow-wish-auto"/)
  assert.match(activity, /const snowWishAuto = ref\(true\)/)
  assert.match(activity, /v-model="snowWishAuto" label="雪乡围炉自动领取"/)
  assert.match(activity, /snowWishAuto: !!snowWishAuto\.value/)
})

test('雪乡围炉在活动目录里已适配，可打开详情页', () => {
  const read = rel => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
  const registry = read('components/activity/gameplays/index.ts')
  const store = read('stores/activity-center.ts')
  const center = read('views/ActivityCenter.vue')
  const detail = read('views/activity-center/SnowWishActivityPage.vue')

  assert.match(registry, /snow: \{ key: 'snow'/)
  assert.match(registry, /'2026122200', '2026122201'/)
  assert.match(registry, /name\.includes\('雪乡'\)/)
  assert.match(store, /gameplayKey === 'snow'/)
  assert.match(center, /<SnowWishActivityPage v-else-if="selectedActivity === 'snow'"/)
  assert.match(detail, /\/api\/activity-center\/snow-wish/)
  assert.match(detail, /\/api\/activity-center\/snow-wish\/claim/)
  assert.match(detail, /data-testid="snow-wish-detail"/)
  assert.match(detail, /data-testid="snow-share-reward"/)
  assert.doesNotMatch(detail, /github\.com/i)
})
