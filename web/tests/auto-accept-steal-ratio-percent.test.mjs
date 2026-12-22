import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
// eslint-disable-next-line test/no-import-node-test -- This project uses the Node.js test runner.
import test from 'node:test'

const form = await readFile(new URL('../src/components/settings/AutomationSettingsForm.vue', import.meta.url), 'utf8')
const career = await readFile(new URL('../src/components/CareerHarvestSteal.vue', import.meta.url), 'utf8')

test('自动通过好友申请：收偷比过滤改为单个「收偷比上限 (%)」输入框', () => {
  assert.match(form, /v-model\.number="autoAcceptStealRatioPercent"/)
  assert.match(form, /label="收偷比上限 \(%\)"/)
  assert.match(form, /step="0\.1"/)
  assert.match(form, /max="1000"/)
  assert.doesNotMatch(form, /v-model\.number="settings\.autoAcceptHarvestStealHarvest"/)
  assert.doesNotMatch(form, /v-model\.number="settings\.autoAcceptHarvestStealSteal"/)
  assert.match(form, /按「偷菜 ÷ 收获 × 100%」计算，大于该百分比的申请会直接拒绝（例如 12\.5% 等同于原来的 8:1，50% 表示偷菜不超过收获的一半）/)
})

test('自动通过好友申请：旧 8:1 读取换算为 12.5%，保存按 1000 : round(百分比 × 10)', () => {
  const toPercent = (h, s) => Math.round((s / h) * 1000) / 10
  const toParts = p => ({ harvest: 1000, steal: Math.round(p * 10) })
  assert.equal(toPercent(8, 1), 12.5)
  assert.deepEqual(toParts(12.5), { harvest: 1000, steal: 125 })
  assert.deepEqual(toParts(50), { harvest: 1000, steal: 500 })
  assert.match(form, /return Math\.round\(\(stealPart \/ harvestPart\) \* 1000\) \/ 10/)
  assert.match(form, /settings\.value\.autoAcceptHarvestStealHarvest = 1000/)
  assert.match(form, /settings\.value\.autoAcceptHarvestStealSteal = Math\.round\(percent \* 10\)/)
})

test('生涯收偷比组件：牧场「累计产物」使用牧场图标，农场麦穗不变；牧场文案「收取好友」', () => {
  const ranch = career.slice(career.indexOf('const ranchMetrics'), career.indexOf('<\/script>') > 0 ? undefined : undefined)
  const ranchBlock = ranch.slice(0, ranch.indexOf('])'))
  assert.match(ranchBlock, /label: '累计产物',[\s\S]*?icon: 'i-carbon-box text-amber-500'/)
  assert.doesNotMatch(ranchBlock, /i-carbon-wheat/)
  assert.match(ranchBlock, /label: '收取好友',/)
  assert.doesNotMatch(ranchBlock, /label: '收取好友产物'/)
  const farmBlock = career.slice(career.indexOf('const farmMetrics'), career.indexOf('const ranchMetrics'))
  assert.match(farmBlock, /i-carbon-wheat text-green-500/)
})

test('首页牧场生涯卡片：只保留累计产物 / 收取好友 / 收偷比 3 格，累计成熟放进累计产物悬停提示', () => {
  const start = career.indexOf('const ranchMetrics')
  const ranchBlock = career.slice(start, career.indexOf('])', start))
  const labels = [...ranchBlock.matchAll(/label: '([^']+)'/g)].map(m => m[1])
  assert.deepEqual(labels, ['累计产物', '收取好友', '收偷比'])
  assert.ok(ranchBlock.includes('累计成熟 ' + '$' + "{mature.value.toLocaleString('zh-CN')} 次"))
})

test('首页去掉「牧场待处理」卡片，无缓存兜底标题改为「牧场生涯 / 设施」', async () => {
  const dash = await readFile(new URL('../src/views/Dashboard.vue', import.meta.url), 'utf8')
  assert.doesNotMatch(dash, /牧场待处理/)
  assert.doesNotMatch(dash, /TODO_ICONS/)
  assert.doesNotMatch(dash, /ranchSnap\.todo/)
  assert.match(dash, /牧场生涯 \/ 设施/)
})

test('首页账号卡：农场 / 牧场经验左右两栏，各自显示本次经验/时与升级预计，不再显示估算说明', async () => {
  const dash = await readFile(new URL('../src/views/Dashboard.vue', import.meta.url), 'utf8')
  assert.match(dash, /ov-exps ov-exps--split/)
  assert.match(dash, /ranchExpRateText/)
  assert.match(dash, /farmUpgradeText/)
  assert.match(dash, /ranchUpgradeText/)
  assert.doesNotMatch(dash, /LevelForecast/)
  assert.doesNotMatch(dash, /收获排期 + 历史均值/)
})

test('首页库存卡片加入狗粮剩余时长', async () => {
  const dash = await readFile(new URL('../src/views/Dashboard.vue', import.meta.url), 'utf8')
  assert.match(dash, /dogFoodTile/)
  assert.match(dash, /[...farm, dogFoodTile.value, ...ranch]/)
  assert.match(dash, /90004: 86400, 90005: 3 \* 86400, 90006: 5 \* 86400/)
  assert.match(dash, /protectDuration/)
})
