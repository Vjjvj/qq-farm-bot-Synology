// 2026-12-22 今日农场 / 今日牧场：经验、资产、库存每日净增减的显示
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')

const source = readFileSync(new URL('../src/utils/fnos-overview.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const mod = { exports: {} }
// eslint-disable-next-line no-new-func
new Function('module', 'exports', 'require', outputText)(mod, mod.exports, require)
const o = mod.exports

test('增减文字：+100 / +80 / -50 / 0，千分位', () => {
  assert.equal(o.formatTodayDelta({ delta: 100 }), '+100')
  assert.equal(o.formatTodayDelta({ delta: 80 }), '+80')
  assert.equal(o.formatTodayDelta({ delta: -50 }), '-50')
  assert.equal(o.formatTodayDelta({ delta: 0 }), '0')
  assert.equal(o.formatTodayDelta({ delta: 12340 }), '+12,340')
  assert.equal(o.formatTodayDelta({ delta: -1200 }), '-1,200')
})

test('小时类库存：+1.5h / -0.5h / 0h', () => {
  assert.equal(o.formatTodayDelta({ delta: 5400, unit: 'hours' }), '+1.5h')
  assert.equal(o.formatTodayDelta({ delta: -1800, unit: 'hours' }), '-0.5h')
  assert.equal(o.formatTodayDelta({ delta: 0, unit: 'hours' }), '0h')
  assert.equal(o.formatTodayDelta({ delta: 60, unit: 'hours' }), '0h')
  assert.equal(o.formatTodayDelta({ delta: 3600 * 1234.5, unit: 'hours' }), '+1,234.5h')
})

test('颜色：增加 up、减少 down、不变 zero', () => {
  assert.equal(o.todayDeltaTone({ delta: 1 }), 'up')
  assert.equal(o.todayDeltaTone({ delta: -1 }), 'down')
  assert.equal(o.todayDeltaTone({ delta: 0 }), 'zero')
  assert.equal(o.todayDeltaTone({ delta: 60, unit: 'hours' }), 'zero')
})

test('分组：经验与资产一组、库存一组；没有记录的一边不显示', () => {
  const view = {
    date: '2026-12-22',
    farm: { exp: [{ key: 'farmExp', label: '经验', delta: 300 }], assets: [{ key: 'coupon', label: '点券', delta: -50 }], stock: [{ key: 'f1011', label: '普通化肥', unit: 'hours', delta: 5400 }] },
    ranch: { exp: [], assets: [], stock: [] },
  }
  const farm = o.todayDeltaGroups(view, 'farm')
  assert.deepEqual(farm.map(g => [g.label, g.items.map(i => i.label)]), [['经验与资产', ['经验', '点券']], ['库存', ['普通化肥']]])
  assert.deepEqual(o.todayDeltaGroups(view, 'ranch'), [])
  assert.deepEqual(o.todayDeltaGroups(null, 'farm'), [])
})

test('运行日志今日农场 / 今日牧场按操作统计、经验 / 资产 / 库存增减分段显示；首页右侧不再有今日收益统计', () => {
  const dash = readFileSync(new URL('../src/views/Dashboard.vue', import.meta.url), 'utf8')
  const log = readFileSync(new URL('../src/components/RunLogCard.vue', import.meta.url), 'utf8')
  assert.match(log, /farmDeltaGroups/)
  assert.match(log, /ranchDeltaGroups/)
  assert.match(log, /todayDelta\.value = data\?\.ok \? \(data\.data\?\.todayDelta \|\| null\) : null/)
  assert.match(log, /操作统计/)
  assert.match(log, /\{\{ grp\.label \}\}增减/)
  assert.match(log, /fnos-day-summary__section/)
  // 经验、资产、库存各自一段
  assert.match(log, /key: 'exp', label: '经验'/)
  assert.match(log, /key: 'assets', label: '资产'/)
  assert.match(log, /key: 'stock', label: '库存'/)
  assert.doesNotMatch(dash, /今日收益统计/)
  assert.doesNotMatch(dash, /deltaGroups/)
  // 牧场经验/时仍用今日牧场经验增减估算，todayDelta 继续读取
  assert.match(dash, /todayDelta\.value = data\.data\?\.todayDelta/)
})
