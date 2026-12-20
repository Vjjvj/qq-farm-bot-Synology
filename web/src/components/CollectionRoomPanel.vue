<script setup lang="ts">
import type { CollectionItem, CollectionReward, CollectionSeries } from '@/stores/collections'
import { NButton } from 'naive-ui/es/button'
import { NCard } from 'naive-ui/es/card'
import { NModal } from 'naive-ui/es/modal'
import { NSelect } from 'naive-ui/es/select'
import { storeToRefs } from 'pinia'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import CollectionRulesPopover from '@/components/CollectionRulesPopover.vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BookOverview from '@/components/illustrated/BookOverview.vue'
import BookSection from '@/components/illustrated/BookSection.vue'
import BookToolbar from '@/components/illustrated/BookToolbar.vue'
import EmptyState from '@/components/ui/EmptyState.vue'
import { vLazySrc } from '@/directives/lazy-src'
import { useAccountStore } from '@/stores/account'
import { useCollectionsStore } from '@/stores/collections'
import { useStatusStore } from '@/stores/status'
import { useToastStore } from '@/stores/toast'

/**
 * 个人 → 珍藏室：全部为手动操作（激活 / 升星 / 领取评分奖励 / 场景展示），不包含任何后台自动任务。
 * 数据与操作全部走 /api/collections（GET 快照，POST upgrade | claim | display）。
 */
const GOLD_ITEM_ID = 1001

const { currentAccountId } = storeToRefs(useAccountStore())
const statusStore = useStatusStore()
const { status, currentAccountConnected: isConnected } = storeToRefs(statusStore)
const store = useCollectionsStore()
const { data, loading, error, pending } = storeToRefs(store)
const toast = useToastStore()

const seriesId = ref(0)
const search = ref('')
const statusFilter = ref('all')
const selected = ref<CollectionItem | null>(null)
const rewardsOpen = ref(false)
const confirmation = ref<CollectionItem | null>(null)

const RARITY_COLORS: Record<number, string> = { 1: 'var(--ui-primary)', 2: 'var(--ui-blue)', 3: 'var(--ui-violet)', 4: 'var(--ui-warning)' }
function rarityColor(rarity: number) {
  return RARITY_COLORS[rarity] || 'var(--ui-primary)'
}

function formatCount(value: string | number | undefined) {
  const n = Number(value)
  return Number.isFinite(n) ? n.toLocaleString() : String(value ?? 0)
}

function bigCount(value: string | number | undefined) {
  try {
    return BigInt(String(value ?? '0').split('.')[0] || '0')
  }
  catch {
    return 0n
  }
}

const goldBalance = computed<number | null>(() => {
  const gold = status.value?.status?.gold
  return gold == null || !Number.isFinite(Number(gold)) ? null : Number(gold)
})

function copiesNeeded(item: CollectionItem) {
  return item.nextStarCosts.find(cost => cost.itemId === item.id)?.count
}
function goldNeeded(item: CollectionItem) {
  return item.nextStarCosts.filter(cost => cost.itemId === GOLD_ITEM_ID).reduce((sum, cost) => sum + Number(cost.count || 0), 0)
}
function goldEnough(item: CollectionItem) {
  const need = goldNeeded(item)
  if (!need)
    return true
  return goldBalance.value === null || goldBalance.value >= need
}
function copiesEnough(item: CollectionItem) {
  const need = copiesNeeded(item)
  return !!need && bigCount(item.ownCount) >= bigCount(need)
}
/** 可操作：已解锁、未满星、藏品份数足够，并且（升星时）金币足够。 */
function canOperate(item: CollectionItem) {
  return item.unlocked && item.starLevel < item.maxStarLevel && item.nextStarCosts.length > 0 && copiesEnough(item) && goldEnough(item)
}

function itemStatus(item: CollectionItem) {
  return item.activated ? 'active' : bigCount(item.ownCount) > 0n ? 'pending' : 'missing'
}
function itemState(item: CollectionItem) {
  if (!item.unlocked)
    return '未解锁'
  return { active: '已激活', pending: '待激活', missing: '未获得' }[itemStatus(item)]
}
function operateLabel(item: CollectionItem) {
  return item.activated ? '升星' : '激活'
}
function operateTitle(item: CollectionItem) {
  if (!item.unlocked)
    return '未满足解锁条件'
  if (!copiesEnough(item))
    return `藏品不足，需要 ${copiesNeeded(item) ?? '?'} 份，当前持有 ${item.ownCount}`
  if (!goldEnough(item))
    return `金币不足，需要 ${goldNeeded(item).toLocaleString()}`
  return ''
}
function costText(costs: CollectionReward[]) {
  return costs.map(cost => `${cost.name} ×${formatCount(cost.count)}`).join('、')
}

const allEntries = computed(() => (data.value?.series || []).flatMap(series => series.items.map(item => ({ series, item }))))
const statusFilters = computed(() => {
  let ready = 0
  let active = 0
  let missing = 0
  for (const { item } of allEntries.value) {
    if (canOperate(item))
      ready++
    if (item.activated)
      active++
    if (!item.activated && bigCount(item.ownCount) === 0n)
      missing++
  }
  return [
    { value: 'all', label: '全部', count: allEntries.value.length },
    { value: 'ready', label: '可激活/可升星', count: ready },
    { value: 'active', label: '已激活', count: active },
    { value: 'missing', label: '未拥有', count: missing },
  ]
})
const seriesOptions = computed(() => [{ label: '全部系列', value: 0 }, ...(data.value?.series || []).map(series => ({ label: `${series.name}（${series.rarityName}）`, value: series.id }))])
const visibleSeries = computed(() => {
  const keyword = search.value.trim()
  return (data.value?.series || []).filter(series => !seriesId.value || series.id === seriesId.value).map(series => ({
    ...series,
    items: series.items.filter((item) => {
      if (keyword && !(`${item.name} ${series.name}`).includes(keyword))
        return false
      if (statusFilter.value === 'ready')
        return canOperate(item)
      if (statusFilter.value === 'active')
        return item.activated
      if (statusFilter.value === 'missing')
        return !item.activated && bigCount(item.ownCount) === 0n
      return true
    }),
  })).filter(series => series.items.length)
})

const progress = computed(() => data.value?.nextRewardScore ? Math.min(100, data.value.score / data.value.nextRewardScore * 100) : 100)
const claimableMilestones = computed(() => (data.value?.milestones || []).filter(row => row.reached && !row.claimed))
const displayItem = computed(() => {
  const id = data.value?.display?.itemId
  return id ? allEntries.value.find(entry => String(entry.item.id) === String(id))?.item || null : null
})
const displayPedestal = computed(() => {
  const id = data.value?.display?.pedestalId
  return id ? data.value?.pedestals.find(row => String(row.id) === String(id)) || null : null
})
const selectedSeries = computed<CollectionSeries | undefined>(() => data.value?.series.find(series => series.items.some(item => item.id === selected.value?.id)))
const busy = computed(() => !!pending.value || loading.value)

async function refresh() {
  if (currentAccountId.value && isConnected.value && !pending.value)
    await store.fetch(currentAccountId.value)
}

async function operate(action: 'upgrade' | 'claim' | 'display', input: Record<string, unknown>, message: string) {
  const result = await store.operate(String(currentAccountId.value || ''), action, input)
  if (result.stale)
    return result
  if (result.ok)
    toast.success(result.data?.skipped ? '当前状态已更新，无需重复操作' : message)
  else
    toast.error(result.error || '藏品操作失败')
  return result
}

function requestUpgrade(item: CollectionItem) {
  if (busy.value || !canOperate(item))
    return
  confirmation.value = item
}

async function confirmUpgrade() {
  const item = confirmation.value
  if (!item)
    return
  await operate('upgrade', {
    collectionId: item.id,
    expectedStarLevel: item.starLevel,
    expectedCosts: item.nextStarCosts.map(cost => ({ itemId: cost.itemId, count: cost.count })),
  }, item.activated ? `${item.name} 已升至 ${item.starLevel + 1} 星` : `${item.name} 已激活（1 星）`)
  if (confirmation.value === item)
    confirmation.value = null
}

async function claimRewards() {
  if (busy.value || !claimableMilestones.value.length)
    return
  const count = claimableMilestones.value.length
  const result = await operate('claim', {}, `已领取 ${count} 档评分奖励`)
  if (result?.ok && Array.isArray(result.data?.rewards) && result.data.rewards.length)
    toast.success(`获得：${result.data.rewards.map((reward: any) => `${reward.name} ×${formatCount(reward.count)}`).join('、')}`)
}

async function toggleDisplay(item: CollectionItem) {
  if (busy.value || !item.activated)
    return
  await operate('display', {
    collectionId: item.id,
    displayed: !item.displayed,
    expectedDisplayItemId: data.value?.display?.itemId || '0',
  }, item.displayed ? `已取消展示 ${item.name}` : `已在场景中展示 ${item.name}`)
}

async function clearDisplay() {
  if (displayItem.value)
    await toggleDisplay(displayItem.value)
}

watch(data, () => {
  if (selected.value)
    selected.value = allEntries.value.find(entry => entry.item.id === selected.value?.id)?.item || null
  if (confirmation.value)
    confirmation.value = allEntries.value.find(entry => entry.item.id === confirmation.value?.id)?.item || null
})
watch([currentAccountId, isConnected], () => {
  store.reset()
  selected.value = null
  rewardsOpen.value = false
  confirmation.value = null
  void refresh()
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => store.reset())
</script>

<template>
  <div class="personal-panel collection-room">
    <EmptyState v-if="!currentAccountId" title="请先选择账号" description="在左侧选择账号后查看珍藏室" icon="i-carbon-user-avatar" />
    <EmptyState v-else-if="!isConnected" title="账号未运行" description="启动账号后会读取珍藏室" icon="i-carbon-connection-signal-off" />
    <EmptyState v-else-if="error && !data" title="珍藏室读取失败" :description="error" tone="error" icon="i-carbon-warning-alt">
      <NButton secondary :loading="loading" @click="refresh">
        重新读取
      </NButton>
    </EmptyState>
    <div v-else-if="loading && !data" class="room-loading" role="status" aria-label="正在读取珍藏室">
      <span class="i-svg-spinners-90-ring-with-bg" />
    </div>

    <template v-else-if="data">
      <BookOverview
        title="珍藏室"
        icon="i-carbon-trophy"
        :badge-value="data.activatedCount"
        badge-label="已激活"
        :caption="`共 ${data.totalCount} 件 · 收藏评分 ${data.score.toLocaleString()}`"
        :progress-text="data.nextRewardScore === null ? '' : `${data.score.toLocaleString()} / ${data.nextRewardScore.toLocaleString()}`"
        :percent="progress"
        :hint="data.nextRewardScore === null ? '评分奖励已全部领取' : '距下一档评分奖励'"
      >
        <template #actions>
          <NButton
            v-if="claimableMilestones.length"
            type="primary"
            :loading="pending === 'claim'"
            :disabled="busy"
            @click="claimRewards"
          >
            <template #icon>
              <span class="i-carbon-gift" />
            </template>
            领取评分奖励（{{ claimableMilestones.length }}）
          </NButton>
          <NButton secondary :disabled="busy" @click="rewardsOpen = true">
            评分奖励
          </NButton>
          <NButton secondary :loading="loading" :disabled="!!pending" aria-label="刷新珍藏室" title="刷新珍藏室" @click="refresh">
            <template #icon>
              <span class="i-carbon-renew" />
            </template>
          </NButton>
        </template>
        <template v-if="data.currentBuffs.length">
          <span class="book-chip-label">当前加成</span>
          <span v-for="buff in data.currentBuffs" :key="buff.id" class="book-chip">{{ buff.description }}</span>
        </template>
      </BookOverview>

      <section class="room-display" aria-label="场景展示位">
        <span class="room-display__icon" aria-hidden="true">
          <img v-if="displayItem?.image" :src="displayItem.image" alt="">
          <span v-else class="i-carbon-image" />
        </span>
        <div class="room-display__copy">
          <small>场景展示位</small>
          <strong v-if="displayItem">{{ displayItem.name }}<span class="room-display__star">{{ displayItem.starLevel }} 星</span></strong>
          <strong v-else-if="data.display">藏品 {{ data.display.itemId }}</strong>
          <strong v-else class="is-empty">暂未展示藏品</strong>
          <span v-if="displayPedestal" class="room-display__pedestal">展台：{{ displayPedestal.name }}</span>
        </div>
        <NButton v-if="displayItem" size="small" secondary :disabled="busy" :loading="pending === 'display'" @click="clearDisplay">
          取消展示
        </NButton>
      </section>

      <p v-if="error" class="room-inline-error" role="alert">
        {{ error }}
      </p>

      <BookToolbar v-model:filter="statusFilter" v-model:query="search" :filters="statusFilters" label="珍藏室筛选" placeholder="搜索藏品或系列">
        <NSelect v-model:value="seriesId" :options="seriesOptions" size="small" class="series-select" aria-label="藏品系列" />
      </BookToolbar>

      <BookSection
        v-for="series in visibleSeries"
        :key="series.id"
        :title="series.name"
        :tag="series.rarityName"
        :count="`${series.activatedCount} / ${series.totalCount}`"
        :description="series.description"
        :accent="rarityColor(series.rarity)"
      >
        <template #title-extra>
          <CollectionRulesPopover :title="series.name" :rules="series.mutationRules" />
        </template>
        <article
          v-for="item in series.items"
          :key="item.id"
          class="room-card"
          :class="{ 'is-missing': itemStatus(item) === 'missing', 'is-displayed': item.displayed }"
          :style="{ '--tile-accent': rarityColor(series.rarity) }"
        >
          <button type="button" class="room-card__main" :aria-label="`${item.name}，${itemState(item)}，查看详情`" @click="selected = item">
            <span class="room-card__well">
              <img v-if="item.image" v-lazy-src="item.image" :alt="item.name" loading="lazy" decoding="async">
              <span v-else class="i-carbon-trophy" aria-hidden="true" />
              <span v-if="item.displayed" class="room-card__badge"><span class="i-carbon-view" aria-hidden="true" />展示中</span>
              <span v-else-if="item.isNew" class="room-card__badge is-new">新</span>
            </span>
            <span class="room-card__body">
              <span class="room-card__title">
                <b>{{ item.name }}</b>
                <span class="room-card__rarity">{{ series.rarityName }}</span>
              </span>
              <span class="room-card__series">{{ series.name }}</span>
              <span class="tile-stars" :aria-label="`${item.starLevel} 星，共 ${item.maxStarLevel || 5} 星`">
                <span v-for="star in item.maxStarLevel || 5" :key="star" class="i-carbon-star-filled" :class="{ 'is-lit': star <= item.starLevel }" />
              </span>
              <span class="room-card__meta">
                <span :class="{ 'is-warning': !item.activated && bigCount(item.ownCount) > 0n }">{{ itemState(item) }}</span>
                <span>持有 {{ item.ownCount }}</span>
                <span v-if="item.activated">{{ item.score.toLocaleString() }} 分</span>
              </span>
              <span v-if="item.starLevel < item.maxStarLevel && item.nextStarCosts.length" class="room-card__costs">
                {{ item.activated ? `${item.starLevel + 1} 星` : '激活' }}需：
                <span v-for="cost in item.nextStarCosts" :key="cost.itemId" :class="{ 'is-lack': cost.itemId === item.id ? !copiesEnough(item) : cost.itemId === GOLD_ITEM_ID ? !goldEnough(item) : false }">
                  <img v-if="cost.image" :src="cost.image" alt="">{{ cost.itemId === item.id ? '藏品' : cost.name }} ×{{ formatCount(cost.count) }}
                </span>
              </span>
              <span v-else-if="item.starLevel >= item.maxStarLevel" class="room-card__costs is-max">已满星</span>
              <span v-if="!item.unlocked && item.requirements.length" class="room-card__lock">{{ item.requirements.join('；') }}</span>
            </span>
          </button>
          <div class="room-card__actions">
            <NButton
              v-if="item.activated"
              size="small"
              secondary
              :disabled="busy"
              :loading="pending === 'display'"
              @click="toggleDisplay(item)"
            >
              {{ item.displayed ? '取消展示' : '展示' }}
            </NButton>
            <NButton
              v-if="item.starLevel < item.maxStarLevel"
              size="small"
              type="primary"
              :secondary="!canOperate(item)"
              :disabled="busy || !canOperate(item)"
              :loading="pending === 'upgrade' && confirmation?.id === item.id"
              :title="operateTitle(item)"
              @click="requestUpgrade(item)"
            >
              {{ operateLabel(item) }}
            </NButton>
          </div>
        </article>
      </BookSection>
      <EmptyState v-if="!visibleSeries.length" bare title="没有符合条件的藏品" description="换个系列、状态或搜索词试试" icon="i-carbon-search" />
    </template>

    <NModal :show="!!selected" @update:show="show => { if (!show) selected = null }">
      <NCard v-if="selected" class="max-w-md w-[calc(100vw-32px)]" :title="selected.name" closable @close="selected = null">
        <div class="collection-detail" :style="{ '--tile-accent': rarityColor(selectedSeries?.rarity || 1) }">
          <div class="collection-detail__hero">
            <span class="collection-detail__well" :class="{ 'is-missing': itemStatus(selected) === 'missing' }">
              <img v-if="selected.image" :src="selected.image" :alt="selected.name">
            </span>
            <div class="collection-detail__heading">
              <span class="collection-detail__series"><b>{{ selectedSeries?.rarityName }}</b>{{ selectedSeries?.name }}</span>
              <span class="tile-stars is-large" :aria-label="`${selected.starLevel} 星，共 ${selected.maxStarLevel || 5} 星`">
                <span v-for="star in selected.maxStarLevel || 5" :key="star" class="i-carbon-star-filled" :class="{ 'is-lit': star <= selected.starLevel }" />
              </span>
              <p v-if="selected.description">
                {{ selected.description }}
              </p>
            </div>
          </div>
          <dl class="collection-detail__stats">
            <div><dt>状态</dt><dd>{{ itemState(selected) }}</dd></div>
            <div><dt>持有</dt><dd>{{ selected.ownCount }}</dd></div>
            <div><dt>评分</dt><dd>{{ selected.score.toLocaleString() }}</dd></div>
          </dl>
          <div class="collection-detail__block">
            <strong>{{ selected.nextStarCosts.length ? (selected.activated ? `升至 ${selected.starLevel + 1} 星需要` : '激活需要') : '已达最高星级' }}</strong>
            <div v-if="selected.nextStarCosts.length" class="collection-detail__costs">
              <span v-for="cost in selected.nextStarCosts" :key="cost.itemId">
                <img v-if="cost.image" :src="cost.image" alt="">{{ cost.itemId === selected.id ? `${cost.name}（藏品）` : cost.name }}<b>×{{ formatCount(cost.count) }}</b>
              </span>
            </div>
            <small v-if="goldNeeded(selected) && goldBalance !== null" class="collection-detail__gold">当前金币 {{ goldBalance.toLocaleString() }}</small>
          </div>
          <ul v-if="selected.requirements.length" class="collection-detail__requirements">
            <li v-for="requirement in selected.requirements" :key="requirement">
              {{ requirement }}
            </li>
          </ul>
          <div class="flex justify-end gap-2">
            <NButton v-if="selected.activated" secondary :disabled="busy" :loading="pending === 'display'" @click="toggleDisplay(selected)">
              {{ selected.displayed ? '取消展示' : '展示' }}
            </NButton>
            <NButton
              v-if="selected.starLevel < selected.maxStarLevel"
              type="primary"
              :disabled="busy || !canOperate(selected)"
              :loading="pending === 'upgrade'"
              :title="operateTitle(selected)"
              @click="requestUpgrade(selected)"
            >
              {{ operateLabel(selected) }}
            </NButton>
          </div>
        </div>
      </NCard>
    </NModal>

    <NModal v-model:show="rewardsOpen">
      <NCard class="max-w-xl w-[calc(100vw-32px)]" title="珍藏室评分奖励" closable @close="rewardsOpen = false">
        <div class="milestone-list dialog-scroll custom-scrollbar">
          <div v-for="milestone in data?.milestones" :key="milestone.level" class="milestone" :class="{ 'is-claimed': milestone.claimed, 'is-reached': milestone.reached && !milestone.claimed }">
            <div class="milestone__score">
              <b>{{ milestone.score.toLocaleString() }}</b><small>评分</small>
            </div>
            <div class="milestone__rewards">
              <span v-for="buff in milestone.buffs" :key="buff.id" class="milestone__buff">{{ buff.description }}</span>
              <span v-for="reward in milestone.rewards" :key="reward.itemId">
                <img v-if="reward.image" v-lazy-src="reward.image" alt="" loading="lazy" decoding="async">{{ reward.name }} ×{{ reward.count }}
              </span>
            </div>
            <NButton v-if="milestone.reached && !milestone.claimed" size="small" type="primary" :loading="pending === 'claim'" :disabled="busy" title="领取全部已达标奖励" @click="claimRewards">
              领取
            </NButton>
            <span v-else class="milestone__state">
              <span v-if="milestone.claimed" class="i-carbon-checkmark" aria-hidden="true" />{{ milestone.claimed ? '已领取' : '未达成' }}
            </span>
          </div>
        </div>
      </NCard>
    </NModal>

    <ConfirmModal
      :show="!!confirmation"
      :title="confirmation?.activated ? '确认升星' : '确认激活'"
      :message="confirmation ? `${confirmation.name}：${confirmation.starLevel} 星 → ${confirmation.starLevel + 1} 星\n本次消耗：${costText(confirmation.nextStarCosts)}${goldNeeded(confirmation) && goldBalance !== null ? `\n当前金币：${goldBalance.toLocaleString()}` : ''}` : ''"
      :confirm-text="confirmation?.activated ? '确认升星' : '确认激活'"
      :loading="pending === 'upgrade'"
      @confirm="confirmUpgrade"
      @cancel="confirmation = null"
    />
  </div>
</template>

<style scoped>
.collection-room {
  padding-bottom: 24px;
}

.collection-room :deep(.book-section__grid) {
  grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
  gap: 12px;
}

.room-loading {
  display: grid;
  min-height: 240px;
  place-items: center;
  color: var(--ui-primary);
  font-size: 28px;
}

.room-inline-error {
  margin: 0;
  padding: 8px 12px;
  border-radius: 10px;
  color: var(--ui-danger, #d03050);
  background: color-mix(in srgb, var(--ui-danger, #d03050) 10%, transparent);
  font-size: 13px;
}

.series-select {
  width: 170px;
  flex: none;
}

.room-display {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border: 1px solid var(--ui-border);
  border-radius: 14px;
  background: var(--ui-surface);
}

.room-display__icon {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  border-radius: 12px;
  color: var(--ui-subtle);
  background: var(--ui-surface-soft);
  font-size: 20px;
}

.room-display__icon img {
  width: 80%;
  height: 80%;
  object-fit: contain;
}

.room-display__copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.room-display__copy small,
.room-display__pedestal {
  color: var(--ui-muted);
  font-size: 12px;
}

.room-display__copy strong {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
}

.room-display__copy strong.is-empty {
  color: var(--ui-subtle);
  font-weight: 400;
}

.room-display__star {
  color: var(--ui-warning);
  font-size: 12px;
}

.room-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--ui-border);
  border-radius: 14px;
  background: var(--ui-surface);
  transition: border-color 0.15s ease;
}

.room-card:hover {
  border-color: color-mix(in srgb, var(--tile-accent) 45%, var(--ui-border));
}

.room-card.is-displayed {
  border-color: color-mix(in srgb, var(--tile-accent) 60%, var(--ui-border));
  background: color-mix(in srgb, var(--tile-accent) 6%, var(--ui-surface));
}

.room-card__main {
  display: flex;
  min-width: 0;
  gap: 10px;
  padding: 0;
  border: 0;
  color: inherit;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.room-card__well {
  position: relative;
  display: grid;
  width: 68px;
  height: 68px;
  flex: none;
  place-items: center;
  border-radius: 12px;
  color: var(--tile-accent);
  background: color-mix(in srgb, var(--tile-accent) 10%, var(--ui-surface-soft));
  font-size: 24px;
}

.room-card__well img {
  width: 80%;
  height: 80%;
  object-fit: contain;
}

.room-card.is-missing .room-card__well img {
  opacity: 0.45;
  filter: grayscale(1);
}

.room-card__badge {
  position: absolute;
  bottom: -4px;
  left: 50%;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0 6px;
  border-radius: 999px;
  color: var(--tile-accent);
  background: var(--ui-surface-strong);
  box-shadow: var(--ui-shadow-sm);
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
  transform: translateX(-50%);
}

.room-card__badge.is-new {
  color: #fff;
  background: var(--ui-danger, #d03050);
}

.room-card__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}

.room-card__title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.room-card__title b {
  overflow: hidden;
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.room-card__rarity {
  flex: none;
  padding: 0 6px;
  border-radius: 5px;
  color: var(--tile-accent);
  background: color-mix(in srgb, var(--tile-accent) 13%, transparent);
  font-size: 11px;
  font-weight: var(--fw-600);
  line-height: 18px;
}

.room-card__series {
  color: var(--ui-muted);
}

.room-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}

.room-card__meta .is-warning {
  color: var(--ui-warning);
  font-weight: var(--fw-600);
}

.room-card__costs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
  color: var(--ui-subtle);
}

.room-card__costs > span {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}

.room-card__costs > span.is-lack {
  color: var(--ui-danger, #d03050);
}

.room-card__costs img {
  width: 14px;
  height: 14px;
  object-fit: contain;
}

.room-card__costs.is-max {
  color: var(--ui-primary);
}

.room-card__lock {
  color: var(--ui-subtle);
  font-size: 11px;
}

.room-card__actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: auto;
}

.tile-stars {
  display: flex;
  height: 12px;
  gap: 1px;
  color: var(--ui-border-strong);
  font-size: 10px;
}

.tile-stars .is-lit {
  color: var(--ui-warning);
}

.tile-stars.is-large {
  height: 16px;
  font-size: 13px;
}

.collection-detail {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.collection-detail__hero {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}

.collection-detail__well {
  display: grid;
  width: 96px;
  height: 96px;
  flex: none;
  place-items: center;
  border-radius: 14px;
  background: color-mix(in srgb, var(--tile-accent) 10%, var(--ui-surface-soft));
}

.collection-detail__well img {
  width: 76%;
  height: 76%;
  object-fit: contain;
}

.collection-detail__well.is-missing img {
  opacity: 0.45;
  filter: grayscale(1);
}

.collection-detail__heading {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.collection-detail__series {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--ui-muted);
  font-size: 12px;
}

.collection-detail__series b {
  padding: 0 6px;
  border-radius: 5px;
  color: var(--tile-accent);
  background: color-mix(in srgb, var(--tile-accent) 13%, transparent);
  font-size: 11px;
  font-weight: var(--fw-600);
  line-height: 18px;
}

.collection-detail__heading p {
  margin: 0;
  color: var(--ui-muted);
  font-size: 13px;
  line-height: 1.6;
}

.collection-detail__stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin: 0;
}

.collection-detail__stats > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--ui-surface-soft);
}

.collection-detail__stats dt {
  color: var(--ui-subtle);
  font-size: 11px;
}

.collection-detail__stats dd {
  margin: 0;
  font-weight: var(--fw-600);
  font-variant-numeric: tabular-nums;
}

.collection-detail__block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}

.collection-detail__costs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  color: var(--ui-muted);
  font-variant-numeric: tabular-nums;
}

.collection-detail__costs span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.collection-detail__costs img {
  width: 20px;
  height: 20px;
  object-fit: contain;
}

.collection-detail__gold {
  color: var(--ui-subtle);
  font-size: 12px;
}

.collection-detail__requirements {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  color: var(--ui-muted);
  background: var(--ui-surface-soft);
  font-size: 12px;
  line-height: 1.6;
}

.milestone-list {
  display: flex;
  max-height: 65vh;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
}

.milestone {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr) 64px;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  font-size: 12px;
}

.milestone.is-reached {
  border-color: color-mix(in srgb, var(--ui-primary) 45%, var(--ui-border));
  background: var(--ui-primary-soft);
}

.milestone.is-claimed {
  opacity: 0.55;
}

.milestone__score {
  display: flex;
  flex-direction: column;
}

.milestone__score b {
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

.milestone__score small {
  color: var(--ui-subtle);
  font-size: 11px;
}

.milestone__rewards {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  gap: 4px 12px;
  color: var(--ui-muted);
}

.milestone__rewards > span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.milestone__rewards img {
  width: 22px;
  height: 22px;
  object-fit: contain;
}

.milestone__buff {
  color: var(--ui-primary);
}

.milestone__state {
  color: var(--ui-subtle);
  text-align: right;
  white-space: nowrap;
}

@media (max-width: 639px) {
  .collection-room :deep(.book-section__grid) {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }

  .series-select {
    width: auto;
    flex: 1;
  }

  .milestone {
    grid-template-columns: 60px minmax(0, 1fr);
  }

  .milestone__state {
    grid-column: 2;
    text-align: left;
  }
}
</style>
