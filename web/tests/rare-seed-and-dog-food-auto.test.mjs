import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('自动控制页包含稀有种子金币自动购买与看门狗狗粮双开关及默认值', () => {
  const read = rel => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')
  const form = read('components/settings/AutomationSettingsForm.vue')
  const store = read('stores/setting.ts')
  const page = read('views/Settings.vue')

  assert.match(form, /data-testid="rare-seed-auto"/)
  assert.match(form, /settings\.automation\.rare_seed_auto_buy/)
  assert.match(form, /data-testid="dog-food-auto"/)
  assert.match(form, /settings\.automation\.dog_food_auto_feed/)
  assert.match(form, /settings\.automation\.dog_food_auto_buy/)

  assert.match(store, /rare_seed_auto_buy\?: boolean/)
  assert.match(store, /dog_food_auto_feed\?: boolean/)
  assert.match(store, /dog_food_auto_buy\?: boolean/)

  assert.match(page, /rare_seed_auto_buy: true/)
  assert.match(page, /dog_food_auto_feed: true/)
  assert.match(page, /dog_food_auto_buy: false/)
})
