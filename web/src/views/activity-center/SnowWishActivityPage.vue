<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import api, { getApiErrorMessage } from '@/api'
import ActivityHeader from '@/components/activity/ActivityHeader.vue'
import ActivityShell from '@/components/activity/ActivityShell.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useAccountStore } from '@/stores/account'
import { useToastStore } from '@/stores/toast'

interface SnowWishRewardItem {
  id: number
  count: number
  name: string
  image: string
}

interface SnowWishMilestone {
  tierId: string
  threshold: number
  state: number
  claimable: boolean
  claimed: boolean
  rewards: SnowWishRewardItem[]
}

interface SnowWishPoolItem {
  goodsId: number
  itemId: number
  rarity: number
  name: string
  image: string
  owned: boolean
}

interface SnowWishShopGoods {
  goodsId: number
  name: string
  category: string
  item: SnowWishRewardItem
  cost: SnowWishRewardItem
  owned: boolean
  status: number
}

interface SnowWishStatus {
  title: string
  found: boolean
  groupId: string
  activityId: string
  serverTime: number
  startTime: number | null
  endTime: number | null
  exchangeEndTime: number | null
  active: boolean
  inExchangeExtension: boolean
  autoEnabled: boolean
  balances: {
    wishTickets: number
    stardust: number
    sharePacks: number
    seedPacks: number
  }
  wish: {
    activityId: string
    totalWishCount: number
    specialProgress: number
    specialTarget: number
    dailyWishCount: number
    ownedGoods: number[]
    poolItems: SnowWishPoolItem[]
  } | null
  shareReward: {
    activityId: string
    score: number
    scoreItemId: number
    dailyReward: number
    canClaimDaily: boolean
    canClaimMilestones: boolean
    claimedCount: number
    claimLimit: number
    poolClaimedCount: number
    poolClaimLimit: number
    milestones: SnowWishMilestone[]
  } | null
  shop: SnowWishShopGoods[]
  rules: string[]
  claimableCount: number
  lastAutoClaimAt: number | null
  lastAutoClaimSummary: string
}

const emit = defineEmits<{ back: [] }>()
const accountStore = useAccountStore()
const toast = useToastStore()
const { currentAccountId } = storeToRefs(accountStore)

const status = ref<SnowWishStatus | null>(null)
const loading = ref(false)
const claiming = ref(false)
const error = ref('')
const showRules = ref(false)
let sequence = 0

function formatDateTime(ms: number | null | undefined) {
  if (!ms)
    return '--'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime()))
    return '--'
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

const windowText = computed(() => {
  const s = status.value
  if (!s)
    return ''
  if (s.startTime && s.endTime)
    return `${formatDateTime(s.startTime)} — ${formatDateTime(s.endTime)}`
  return '2026-12-24 10:00 — 2027-01-10'
})

const stateBadgeText = computed(() => {
  const s = status.value
  if (!s)
    return ''
  if (!s.found)
    return '暂未开放'
  if (s.active)
    return '进行中'
  if (s.inExchangeExtension)
    return '兑换延期中'
  return '已结束'
})

const stateBadgeClass = computed(() => {
  const s = status.value
  if (!s || !s.found)
    return 'snow-badge--muted'
  if (s.active)
    return 'snow-badge--active'
  if (s.inExchangeExtension)
    return 'snow-badge--warn'
  return 'snow-badge--muted'
})

const rarityLabel = (rarity: number) => {
  if (rarity >= 5)
    return '限定'
  if (rarity === 4)
    return '稀有'
  return '主题'
}

const milestoneStateLabel = (m: SnowWishMilestone) => {
  if (m.claimed)
    return '已领取'
  if (m.claimable)
    return '可领取'
  return '未达成'
}

async function refresh() {
  const id = String(currentAccountId.value || '')
  if (!id) {
    status.value = null
    error.value = '请先选择账号'
    return
  }
  const current = ++sequence
  loading.value = true
  error.value = ''
  try {
    const res = await api.get('/api/activity-center/snow-wish', {
      headers: { 'x-account-id': id },
      timeout: 20000,
      skipErrorToast: true,
    } as any)
    if (current !== sequence)
      return
    if (!res.data?.ok)
      throw new Error(res.data?.error || '读取雪乡围炉状态失败')
    status.value = res.data.data || null
  }
  catch (e: any) {
    if (current === sequence)
      error.value = getApiErrorMessage(e, '读取雪乡围炉状态失败')
  }
  finally {
    if (current === sequence)
      loading.value = false
  }
}

async function claimRewards() {
  const id = String(currentAccountId.value || '')
  if (!id || claiming.value)
    return
  claiming.value = true
  try {
    const res = await api.post('/api/activity-center/snow-wish/claim', {}, {
      headers: { 'x-account-id': id },
      timeout: 20000,
      skipErrorToast: true,
    } as any)
    if (!res.data?.ok)
      throw new Error(res.data?.error || '领取失败')
    const data = res.data.data || {}
    if (data.status)
      status.value = data.status
    if (data.claimed)
      toast.success(data.message || '奖励已领取')
    else
      toast.info(data.message || '当前没有可领取的奖励')
  }
  catch (e: any) {
    toast.error(getApiErrorMessage(e, '领取失败'))
  }
  finally {
    claiming.value = false
  }
}

watch(currentAccountId, () => {
  refresh()
})

onMounted(() => {
  refresh()
})
</script>

<template>
  <ActivityShell>
    <template #header>
      <ActivityHeader
        :title="status?.title || '雪乡围炉'"
        :subtitle="windowText"
        @back="emit('back')"
      >
        <template #actions>
          <div class="snow-header-actions">
            <BaseButton
              variant="secondary"
              size="sm"
              :loading="loading"
              @click="refresh"
            >
              刷新
            </BaseButton>
            <BaseButton
              v-if="status?.active && (status.claimableCount > 0)"
              variant="primary"
              size="sm"
              :loading="claiming"
              data-testid="snow-claim-btn"
              @click="claimRewards"
            >
              一键领取 ({{ status.claimableCount }})
            </BaseButton>
          </div>
        </template>
      </ActivityHeader>
    </template>

    <main class="activity-content gameplay-content snow-page" data-testid="snow-wish-detail">
      <div v-if="loading && !status" class="snow-card snow-empty">
        正在读取「雪乡围炉」活动数据...
      </div>

      <div v-else-if="error && !status" class="snow-card snow-error">
        <p>{{ error }}</p>
        <BaseButton variant="secondary" size="sm" @click="refresh">
          重试
        </BaseButton>
      </div>

      <template v-else-if="status">
        <!-- 概览与背包资产 -->
        <section class="snow-card" data-testid="snow-overview">
          <div class="snow-card__head">
            <div class="snow-card__title-row">
              <h3>活动概览</h3>
              <span class="snow-badge" :class="stateBadgeClass">{{ stateBadgeText }}</span>
              <span class="snow-badge" :class="status.autoEnabled ? 'snow-badge--auto' : 'snow-badge--muted'">
                {{ status.autoEnabled ? '自动领取：已开启' : '自动领取：已关闭' }}
              </span>
            </div>
            <span v-if="status.lastAutoClaimAt" class="snow-muted">
              上次自动领取：{{ formatDateTime(status.lastAutoClaimAt) }}（{{ status.lastAutoClaimSummary }}）
            </span>
          </div>

          <div class="snow-stats-grid">
            <div class="snow-stat">
              <span class="snow-stat__label">祈愿券</span>
              <strong class="snow-stat__value">{{ status.balances.wishTickets }}</strong>
            </div>
            <div class="snow-stat">
              <span class="snow-stat__label">星尘（永久）</span>
              <strong class="snow-stat__value">{{ status.balances.stardust }}</strong>
            </div>
            <div class="snow-stat">
              <span class="snow-stat__label">有福同享礼包</span>
              <strong class="snow-stat__value">{{ status.balances.sharePacks }}</strong>
            </div>
            <div class="snow-stat">
              <span class="snow-stat__label">雪乡种子礼包</span>
              <strong class="snow-stat__value">{{ status.balances.seedPacks }}</strong>
            </div>
          </div>

          <p class="snow-tip">
            提示：种植 4 品及以上作物触发「雪乡」变异时，收获额外掉落祈愿券 ×1；自动领取仅领取免费/已达标福气值奖励，绝不自动花钻石购券、不自动祈愿抽奖、不自动消耗星尘。
          </p>
        </section>

        <!-- 祈愿进度与限定装扮 -->
        <section v-if="status.wish" class="snow-card" data-testid="snow-wish-progress">
          <div class="snow-card__head">
            <h3>祈愿进度与限定装扮</h3>
            <span class="snow-muted">
              累计祈愿 {{ status.wish.totalWishCount }} 次 · 今日 {{ status.wish.dailyWishCount }} 次 · 特殊祈愿 {{ status.wish.specialProgress }}/{{ status.wish.specialTarget }}
            </span>
          </div>

          <div class="snow-progress-bar">
            <div
              class="snow-progress-bar__fill"
              :style="{ width: `${Math.min(100, Math.round((status.wish.specialProgress / Math.max(1, status.wish.specialTarget)) * 100))}%` }"
            />
          </div>

          <div class="snow-pool-grid">
            <div
              v-for="item in status.wish.poolItems"
              :key="item.goodsId"
              class="snow-pool-item"
              :class="{ 'is-owned': item.owned }"
            >
              <img v-if="item.image" :src="item.image" :alt="item.name" class="snow-pool-item__img">
              <div class="snow-pool-item__body">
                <div class="snow-pool-item__name">
                  {{ item.name }}
                </div>
                <div class="snow-pool-item__meta">
                  <span class="snow-tag" :class="`snow-tag--r${item.rarity}`">{{ rarityLabel(item.rarity) }}</span>
                  <span class="snow-tag" :class="item.owned ? 'snow-tag--owned' : 'snow-tag--unowned'">
                    {{ item.owned ? '已拥有' : '未获得' }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 有福同享（福气值档位与自动领取） -->
        <section class="snow-card" data-testid="snow-share-reward">
          <div class="snow-card__head">
            <div class="snow-card__title-row">
              <h3>有福同享 · 福气值奖励</h3>
              <span v-if="status.shareReward" class="snow-badge snow-badge--active">
                当前福气值：{{ status.shareReward.score }}
              </span>
            </div>
            <BaseButton
              v-if="status.active && status.shareReward"
              variant="primary"
              size="sm"
              :disabled="status.claimableCount <= 0"
              :loading="claiming"
              data-testid="snow-share-claim-btn"
              @click="claimRewards"
            >
              {{ status.claimableCount > 0 ? `领取可领奖励 (${status.claimableCount})` : '暂无可领奖励' }}
            </BaseButton>
          </div>

          <template v-if="status.shareReward">
            <p class="snow-muted">
              今日领取他人礼包：{{ status.shareReward.claimedCount }}/{{ status.shareReward.claimLimit || 3 }}
              <template v-if="status.shareReward.poolClaimLimit > 0">
                · 我发出的礼包已被领：{{ status.shareReward.poolClaimedCount }}/{{ status.shareReward.poolClaimLimit }}
              </template>
              <template v-if="status.shareReward.canClaimDaily">
                · 今日免费奖励待领取（+{{ status.shareReward.dailyReward }}）
              </template>
            </p>

            <div v-if="status.shareReward.milestones.length > 0" class="snow-milestone-list">
              <div
                v-for="m in status.shareReward.milestones"
                :key="m.tierId"
                class="snow-milestone"
                :class="{ 'is-claimable': m.claimable, 'is-claimed': m.claimed }"
              >
                <div class="snow-milestone__left">
                  <strong>福气值 {{ m.threshold }}</strong>
                  <div class="snow-milestone__rewards">
                    <span v-for="r in m.rewards" :key="`${m.tierId}-${r.id}`" class="snow-reward-chip">
                      {{ r.name }} ×{{ r.count }}
                    </span>
                  </div>
                </div>
                <span class="snow-tag" :class="m.claimed ? 'snow-tag--owned' : m.claimable ? 'snow-tag--claimable' : 'snow-tag--unowned'">
                  {{ milestoneStateLabel(m) }}
                </span>
              </div>
            </div>
            <p v-else class="snow-muted">
              暂未下发福气值档位配置。
            </p>
          </template>

          <p v-else class="snow-muted">
            当前活动组未返回「有福同享」子节点（活动开服后会自动识别并支持一键/自动领取）。
          </p>
        </section>

        <!-- 星尘兑换商店预览 -->
        <section v-if="status.shop.length > 0" class="snow-card" data-testid="snow-shop">
          <div class="snow-card__head">
            <h3>星尘兑换商店（只读预览）</h3>
            <span class="snow-muted">为避免误消费星尘，商店仅展示清单，请在游戏内按需兑换</span>
          </div>
          <div class="snow-shop-grid">
            <div
              v-for="g in status.shop"
              :key="g.goodsId"
              class="snow-shop-item"
              :class="{ 'is-owned': g.owned }"
            >
              <div class="snow-shop-item__name">
                {{ g.name }} ×{{ g.item.count }}
              </div>
              <div class="snow-shop-item__meta">
                <span>消耗：{{ g.cost.name }} ×{{ g.cost.count }}</span>
                <span class="snow-tag" :class="g.owned ? 'snow-tag--owned' : 'snow-tag--unowned'">
                  {{ g.owned ? '已拥有' : '可兑换' }}
                </span>
              </div>
            </div>
          </div>
        </section>

        <!-- 活动规则折叠 -->
        <section v-if="status.rules.length > 0" class="snow-card">
          <div class="snow-card__head">
            <h3>活动规则说明</h3>
            <BaseButton variant="secondary" size="sm" @click="showRules = !showRules">
              {{ showRules ? '收起' : '展开' }}
            </BaseButton>
          </div>
          <ul v-if="showRules" class="snow-rules">
            <li v-for="(line, idx) in status.rules" :key="idx">
              {{ line }}
            </li>
          </ul>
        </section>
      </template>
    </main>
  </ActivityShell>
</template>

<style scoped>
.snow-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.snow-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.snow-card {
  border: 1px solid var(--ui-border);
  border-radius: 14px;
  padding: 16px;
  background: var(--ui-surface, rgba(255, 255, 255, 0.72));
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.snow-card__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.snow-card__head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}

.snow-card__title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.snow-badge {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 999px;
  font-weight: 600;
}

.snow-badge--active {
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
}

.snow-badge--auto {
  background: rgba(59, 130, 246, 0.14);
  color: #2563eb;
}

.snow-badge--warn {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.snow-badge--muted {
  background: rgba(107, 114, 128, 0.14);
  color: #6b7280;
}

.snow-muted {
  font-size: 12px;
  color: var(--ui-muted, #6b7280);
  margin: 0;
}

.snow-tip {
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-muted, #6b7280);
  margin: 0;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(59, 130, 246, 0.06);
}

.snow-stats-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.snow-stat {
  border: 1px solid var(--ui-border);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snow-stat__label {
  font-size: 12px;
  color: var(--ui-muted, #6b7280);
}

.snow-stat__value {
  font-size: 20px;
  font-weight: 700;
}

.snow-progress-bar {
  height: 8px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.25);
  overflow: hidden;
}

.snow-progress-bar__fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #38bdf8, #6366f1);
  transition: width 0.25s ease;
}

.snow-pool-grid,
.snow-shop-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 10px;
}

.snow-pool-item,
.snow-shop-item {
  border: 1px solid var(--ui-border);
  border-radius: 10px;
  padding: 10px;
  display: flex;
  align-items: center;
  gap: 10px;
}

.snow-shop-item {
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}

.snow-pool-item.is-owned,
.snow-shop-item.is-owned {
  border-color: rgba(16, 185, 129, 0.4);
  background: rgba(16, 185, 129, 0.05);
}

.snow-pool-item__img {
  width: 36px;
  height: 36px;
  object-fit: contain;
  flex-shrink: 0;
}

.snow-pool-item__body {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snow-pool-item__name,
.snow-shop-item__name {
  font-size: 13px;
  font-weight: 600;
}

.snow-pool-item__meta,
.snow-shop-item__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-muted, #6b7280);
}

.snow-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 6px;
  font-weight: 600;
}

.snow-tag--r5 {
  background: rgba(245, 158, 11, 0.18);
  color: #b45309;
}

.snow-tag--r4 {
  background: rgba(139, 92, 246, 0.16);
  color: #7c3aed;
}

.snow-tag--r3 {
  background: rgba(59, 130, 246, 0.14);
  color: #2563eb;
}

.snow-tag--owned {
  background: rgba(16, 185, 129, 0.15);
  color: #059669;
}

.snow-tag--claimable {
  background: rgba(245, 158, 11, 0.2);
  color: #d97706;
}

.snow-tag--unowned {
  background: rgba(107, 114, 128, 0.14);
  color: #6b7280;
}

.snow-milestone-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.snow-milestone {
  border: 1px solid var(--ui-border);
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.snow-milestone.is-claimable {
  border-color: rgba(245, 158, 11, 0.55);
  background: rgba(245, 158, 11, 0.06);
}

.snow-milestone.is-claimed {
  opacity: 0.78;
}

.snow-milestone__left {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snow-milestone__rewards {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.snow-reward-chip {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(148, 163, 184, 0.14);
}

.snow-rules {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--ui-muted, #6b7280);
}

.snow-empty,
.snow-error {
  align-items: center;
  text-align: center;
  padding: 28px 16px;
}

@media (max-width: 640px) {
  .snow-stats-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
