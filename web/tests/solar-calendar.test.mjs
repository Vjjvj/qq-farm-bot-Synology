import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('节令日历不再按季度过滤，仅分为未领取与已领取两个分组', () => {
  const src = readFileSync(new URL('../src/views/SolarCalendar.vue', import.meta.url), 'utf8')
  assert.match(src, /data-testid="solar-group-tabs"/)
  assert.match(src, /data-testid="solar-tab-unclaimed"/)
  assert.match(src, /data-testid="solar-tab-claimed"/)
  assert.doesNotMatch(src, /season\.value\.eventIds\.includes/)
  assert.match(src, /claimableSeasons/)
})
