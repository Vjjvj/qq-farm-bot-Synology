<script setup lang="ts">
import { NButton } from 'naive-ui/es/button'
import { NTab } from 'naive-ui/es/tabs'
import { storeToRefs } from 'pinia'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import CommerceItemImage from '@/components/commerce/CommerceItemImage.vue'
import CommerceShopBar from '@/components/commerce/CommerceShopBar.vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import PageTabs from '@/components/PageTabs.vue'
import EmptyState from '@/components/ui/EmptyState.vue'
import api, { getApiErrorMessage } from '@/api'
import { useAccountStore } from '@/stores/account'
import { useToastStore } from '@/stores/toast'
import { purchaseMaxCount } from '@/utils/purchase-count'

interface ShopItem {
  id: number
  count: number
  name: string
  image: string
  description?: string
}

interface ShopSummary {
  id: number
  name: string
  label: string
  type: number
  scene: number
  kind: 'normal' | 'rare' | 'rotation'
  purchasable: boolean
}

interface ShopGoods {
  id: number
  goodsId: number
  name: string
  reward: ShopItem
  price: ShopItem & { balance: number | null }
  originalPrice: number | null
  isFree: boolean
  premium: boolean
  limit: { bought: number, max: number, remaining: number } | null
  conditions: Array<{ type: number, param: number, label: string }>
  unlocked: boolean
  owned: boolean
  bagCount: number | null
  maxCount: number
  discountText: string
  purchaseStatus: string
  unavailableReason: string
  purchasable: boolean
}

interface ShopCatalog {
  shop: ShopSummary
  shops: ShopSummary[]
  serverTime: number
  nextRefreshTime: number
  currencies: Array<ShopItem & { balanceKnown: boolean }>
  goods: ShopGoods[]
}

type FilterKey = 'all' | 'unlocked' | 'gold'

const route = useRoute()
const router = useRouter()
const toast = useToastStore()
const { currentAccountId } = storeToRefs(useAccountStore())

const shops = ref<ShopSummary[]>([])
const catalog = ref<ShopCatalog | null>(null)
const loading = ref(false)
const error = ref('')
const purchasingId = ref<number | null>(null)
const filter = ref<FilterKey>('all')
const query = ref('')
const counts = reactive<Record<number, number>>({})
const pendingPremium = ref<{ goods: ShopGoods, count: number } | null>(null)
let requestVersion = 0

const activeShopId = computed(() => {
  const requested = Number(route.query.shop)
  if (shops.value.some(shop => shop.id === requested))
    return requested
  return catalog.value?.shop.id || shops.value[0]?.id || 2
})
const activeShop = computed(() => shops.value.find(shop => shop.id === activeShopId.value) || catalog.value?.shop || null)
const readOnly = computed(() => activeShop.value?.kind === 'rare')

const filters: Array<{ key: FilterKey, label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'unlocked', label: '仅看已解锁' },
  { key: 'gold', label: '金币商品' },
]

const filteredGoods = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return (catalog.value?.goods || []).filter((goods) => {
    if (keyword && !`${goods.name} ${goods.reward.description || ''}`.toLowerCase().includes(keyword) && !String(goods.id).includes(keyword))
      return false
    if (filter.value === 'unlocked')
      return goods.unlocked && goods.purchaseStatus !== 'locked'
    if (filter.value === 'gold')
      return goods.price.id === 1001
    return true
  })
})

const currencies = computed(() => (catalog.value?.currencies || []).map(currency => ({
  id: currency.id,
  name: currency.name,
  image: currency.image,
  amount: currency.balanceKnown ? currency.count : null,
})))

const statusText = computed(() => {
  if (readOnly.value)
    return '稀有商店每轮刷新，这里仅展示，购买请在游戏内进行'
  if (catalog.value?.shop.scene === 2)
    return '牧场商店，使用金券等牧场货币结算'
  return ''
})

function maxFor(goods: ShopGoods) {
  return purchaseMaxCount({
    limitRemaining: goods.limit ? goods.limit.remaining : null,
    costs: goods.isFree ? [] : [{ id: goods.price.id, count: goods.price.count, balance: goods.price.balance }],
    cap: goods.maxCount || 9999,
  })
}

function countFor(goods: ShopGoods) {
  const max = Math.max(1, maxFor(goods))
  return Math.max(1, Math.min(max, counts[goods.id] || 1))
}

function setCount(goods: ShopGoods, value: number) {
  const max = Math.max(1, maxFor(goods))
  counts[goods.id] = Math.max(1, Math.min(max, Math.floor(value) || 1))
}

function inputCount(goods: ShopGoods, event: Event) {
  const input = event.target as HTMLInputElement
  setCount(goods, Number(input.value))
  input.value = String(countFor(goods))
}

function actionLabel(goods: ShopGoods) {
  if (goods.purchasable)
    return goods.isFree ? '领取' : '购买'
  const labels: Record<string, string> = { owned: '已拥有', sold_out: '已售罄', locked: '未解锁', expired: '已下架', read_only: '仅展示' }
  return labels[goods.purchaseStatus] || '不可购买'
}

function conditionText(goods: ShopGoods) {
  return goods.conditions.map(condition => condition.label).join('、')
}

async function load(shopId?: number) {
  const accountId = String(currentAccountId.value || '').trim()
  const version = ++requestVersion
  if (!accountId) {
    shops.value = []
    catalog.value = null
    return
  }
  loading.value = true
  error.value = ''
  try {
    if (!shops.value.length) {
      const listResponse = await api.get('/api/game-shop', { headers: { 'x-account-id': accountId }, skipErrorToast: true } as any)
      if (version !== requestVersion)
        return
      if (!listResponse.data?.ok)
        throw new Error(getApiErrorMessage(listResponse.data, '商店分类读取失败'))
      shops.value = listResponse.data.data?.shops || []
    }
    const requested = shopId || Number(route.query.shop) || 0
    const target = shops.value.some(shop => shop.id === requested) ? requested : (shops.value[0]?.id || 2)
    const response = await api.get(`/api/game-shop/${target}`, { headers: { 'x-account-id': accountId }, skipErrorToast: true } as any)
    if (version !== requestVersion || String(currentAccountId.value || '') !== accountId)
      return
    if (!response.data?.ok)
      throw new Error(getApiErrorMessage(response.data, '商店读取失败'))
    catalog.value = response.data.data
    if (Array.isArray(response.data.data?.shops) && response.data.data.shops.length)
      shops.value = response.data.data.shops
  }
  catch (cause: any) {
    if (version === requestVersion)
      error.value = getApiErrorMessage(cause, '商店读取失败')
  }
  finally {
    if (version === requestVersion)
      loading.value = false
  }
}

function selectShop(id: number) {
  if (purchasingId.value !== null || id === activeShopId.value)
    return
  catalog.value = null
  filter.value = 'all'
  router.replace({ query: { ...route.query, shop: String(id) }, hash: route.hash })
  load(id)
}

function requestBuy(goods: ShopGoods) {
  if (!goods.purchasable || purchasingId.value !== null)
    return
  const count = countFor(goods)
  if (goods.premium) {
    pendingPremium.value = { goods, count }
    return
  }
  buy(goods, count, false)
}

async function confirmPremium() {
  const pending = pendingPremium.value
  if (!pending)
    return
  const ok = await buy(pending.goods, pending.count, true)
  if (ok || purchasingId.value === null)
    pendingPremium.value = null
}

async function buy(goods: ShopGoods, count: number, confirmPremiumFlag: boolean) {
  const accountId = String(currentAccountId.value || '').trim()
  const shopId = catalog.value?.shop.id
  if (!accountId || !shopId)
    return false
  purchasingId.value = goods.id
  try {
    const response = await api.post('/api/game-shop/purchase', {
      shopId,
      goodsId: goods.goodsId,
      count,
      expectedPrice: { id: goods.price.id, count: goods.price.count },
      confirmPremium: confirmPremiumFlag,
    }, { headers: { 'x-account-id': accountId }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(getApiErrorMessage(response.data, '购买失败'))
    if (String(currentAccountId.value || '') !== accountId)
      return false
    const purchase = response.data.data?.purchase
    const rewardText = (purchase?.rewards || []).map((item: ShopItem) => `${item.name} ×${item.count}`).join('、') || `${goods.name} ×${count}`
    const costText = (purchase?.costs || []).map((item: ShopItem) => `${item.count.toLocaleString()} ${item.name}`).join('、')
    toast.success(`购买成功：获得 ${rewardText}${costText ? `，花费 ${costText}` : ''}`)
    if (response.data.data?.catalog)
      catalog.value = response.data.data.catalog
    else
      await load(shopId)
    counts[goods.id] = 1
    return true
  }
  catch (cause: any) {
    toast.error(getApiErrorMessage(cause, '购买失败'))
    await load(shopId)
    return false
  }
  finally {
    purchasingId.value = null
  }
}

watch(currentAccountId, () => {
  shops.value = []
  catalog.value = null
  pendingPremium.value = null
  load()
})

onMounted(() => load())
</script>

<template>
  <div class="game-shop page-stack">
    <PageTabs :value="activeShopId" @update:value="selectShop">
      <NTab v-for="shop in shops" :key="shop.id" :name="shop.id" :disabled="purchasingId !== null && shop.id !== activeShopId">
        {{ shop.label }}
      </NTab>
    </PageTabs>

    <CommerceShopBar
      :status="statusText"
      :currencies="currencies"
      :loading="loading"
      :disabled="!currentAccountId || purchasingId !== null"
      refresh-label="刷新商店"
      @refresh="load(activeShopId)"
    />

    <section v-if="catalog" class="shop-filters" aria-label="商品筛选">
      <div class="shop-filters__chips" role="group" aria-label="商品筛选">
        <NButton
          v-for="entry in filters"
          :key="entry.key"
          size="small"
          :type="filter === entry.key ? 'primary' : 'default'"
          :secondary="filter !== entry.key"
          @click="filter = entry.key"
        >
          {{ entry.label }}
        </NButton>
      </div>
      <label class="shop-search">
        <span class="i-carbon-search" aria-hidden="true" />
        <input v-model="query" type="search" placeholder="搜索商品名称" aria-label="搜索商品">
      </label>
    </section>

    <EmptyState v-if="!currentAccountId" title="请先选择账号" description="商店商品与余额按当前账号读取" icon="i-carbon-user-avatar" />
    <div v-else-if="loading && !catalog" class="shop-loading">
      <span class="i-svg-spinners-90-ring-with-bg" />
    </div>
    <EmptyState v-else-if="!catalog && error" tone="error" title="商店读取失败" :description="error" icon="i-carbon-warning-alt">
      <NButton secondary @click="load(activeShopId)">
        重新读取
      </NButton>
    </EmptyState>
    <EmptyState v-else-if="catalog && filteredGoods.length === 0" title="没有匹配的商品" description="换个筛选或关键词试试" icon="i-carbon-search-locate" />

    <section v-else-if="catalog" class="goods-grid">
      <article
        v-for="goods in filteredGoods"
        :key="goods.id"
        class="goods-card"
        :class="{ 'is-unavailable': !goods.purchasable }"
      >
        <div class="goods-card__visual">
          <CommerceItemImage :src="goods.reward.image" :alt="goods.reward.name" size="md" />
        </div>
        <div class="goods-card__main">
          <div class="goods-card__title">
            <h3 :title="`${goods.name} #${goods.id}`">
              {{ goods.name }}
            </h3>
            <span v-if="goods.reward.count > 1" class="goods-tag">×{{ goods.reward.count }}</span>
            <span v-if="goods.discountText" class="goods-tag">{{ goods.discountText }}</span>
            <span v-if="goods.premium" class="goods-tag is-premium">{{ goods.price.name }}</span>
          </div>
          <p v-if="goods.reward.description" class="goods-card__desc" :title="goods.reward.description">
            {{ goods.reward.description }}
          </p>
          <div class="goods-card__meta">
            <span v-if="conditionText(goods)">{{ conditionText(goods) }}</span>
            <span v-if="goods.limit && goods.limit.max > 0">限购 {{ goods.limit.bought }}/{{ goods.limit.max }}</span>
            <span v-else-if="readOnly && goods.limit">剩余 {{ goods.limit.remaining }}</span>
            <span v-if="goods.bagCount !== null">背包 {{ goods.bagCount.toLocaleString() }}</span>
          </div>
          <div v-if="!goods.purchasable && goods.unavailableReason" class="goods-card__reason">
            {{ goods.unavailableReason }}
          </div>
        </div>
        <div class="goods-card__buy">
          <div class="goods-price">
            <strong v-if="goods.isFree" class="goods-price__free">免费</strong>
            <template v-else>
              <CommerceItemImage :src="goods.price.image" :alt="goods.price.name" size="sm" />
              <strong :title="goods.price.name">{{ goods.price.count.toLocaleString() }}</strong>
              <small>{{ goods.price.name }}</small>
              <del v-if="goods.originalPrice">{{ goods.originalPrice.toLocaleString() }}</del>
            </template>
          </div>
          <div v-if="goods.purchasable && !readOnly" class="stepper">
            <button type="button" title="减少" aria-label="减少" :disabled="purchasingId !== null || countFor(goods) <= 1" @click="setCount(goods, countFor(goods) - 1)">
              <span class="i-carbon-subtract" />
            </button>
            <input :value="countFor(goods)" inputmode="numeric" aria-label="购买数量" :disabled="purchasingId !== null || maxFor(goods) < 1" @input="inputCount(goods, $event)">
            <button type="button" title="增加" aria-label="增加" :disabled="purchasingId !== null || countFor(goods) >= maxFor(goods)" @click="setCount(goods, countFor(goods) + 1)">
              <span class="i-carbon-add" />
            </button>
          </div>
          <NButton
            v-if="!readOnly"
            size="small"
            :type="goods.purchasable ? 'primary' : 'default'"
            :secondary="!goods.purchasable"
            :loading="purchasingId === goods.id"
            :disabled="!goods.purchasable || purchasingId !== null || maxFor(goods) < 1"
            :title="goods.purchasable && maxFor(goods) < 1 ? `${goods.price.name}余额不足或已达上限` : goods.unavailableReason"
            @click="requestBuy(goods)"
          >
            {{ goods.purchasable && maxFor(goods) < 1 ? '余额不足' : actionLabel(goods) }}
          </NButton>
        </div>
      </article>
    </section>

    <ConfirmModal
      :show="!!pendingPremium"
      type="danger"
      title="确认使用非金币货币购买"
      :loading="purchasingId !== null"
      confirm-text="确认购买"
      :message="pendingPremium ? `即将购买 ${pendingPremium.goods.name} ×${pendingPremium.count}，需花费 ${(pendingPremium.goods.price.count * pendingPremium.count).toLocaleString()} ${pendingPremium.goods.price.name}（当前余额 ${pendingPremium.goods.price.balance === null ? '未知' : pendingPremium.goods.price.balance.toLocaleString()}）。该货币不是金币，请确认后再购买。` : ''"
      @confirm="confirmPremium"
      @cancel="purchasingId === null && (pendingPremium = null)"
    />
  </div>
</template>

<style scoped>
.game-shop {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-bottom: 24px;
  color: var(--ui-ink);
}

.shop-filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.shop-filters__chips {
  display: flex;
  min-width: 0;
  gap: 6px;
  overflow-x: auto;
  scrollbar-width: none;
}

.shop-search {
  display: flex;
  width: min(260px, 36vw);
  height: 34px;
  flex: none;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius-control);
  color: var(--ui-subtle);
  background: var(--glass-input);
}

.shop-search input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  color: var(--ui-ink);
  background: transparent;
  font-size: 13px;
}

.shop-loading {
  display: grid;
  min-height: 240px;
  place-items: center;
  color: var(--ui-primary);
  font-size: 28px;
}

.goods-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: 12px;
}

.goods-card {
  display: grid;
  min-width: 0;
  grid-template-columns: 64px minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius-card);
  background: var(--ui-surface);
  box-shadow: inset 0 1px 0 var(--glass-highlight), var(--ui-shadow-sm);
}

.goods-card.is-unavailable {
  opacity: 0.66;
}

.goods-card__main {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.goods-card__title {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.goods-card__title h3 {
  margin: 0;
  overflow: hidden;
  font-size: 14px;
  font-weight: var(--fw-650);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.goods-tag {
  padding: 0 6px;
  border-radius: 999px;
  color: var(--ui-muted);
  background: var(--ui-surface-soft);
  font-size: 11px;
}

.goods-tag.is-premium {
  color: var(--ui-warning);
}

.goods-card__desc {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  color: var(--ui-muted);
  font-size: 12px;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
}

.goods-card__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  color: var(--ui-muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.goods-card__reason {
  color: var(--ui-warning);
  font-size: 12px;
}

.goods-card__buy {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.goods-price {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-variant-numeric: tabular-nums;
}

.goods-price small {
  color: var(--ui-muted);
  font-size: 11px;
}

.goods-price__free {
  color: var(--ui-success, var(--ui-primary));
}

.stepper {
  display: inline-flex;
  height: 28px;
  align-items: center;
  overflow: hidden;
  border: 1px solid var(--ui-border);
  border-radius: 8px;
}

.stepper button {
  display: grid;
  width: 26px;
  height: 100%;
  place-items: center;
  border: 0;
  color: var(--ui-ink);
  background: transparent;
  cursor: pointer;
}

.stepper button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.stepper input {
  width: 44px;
  height: 100%;
  border: 0;
  outline: 0;
  color: var(--ui-ink);
  background: transparent;
  font-size: 13px;
  text-align: center;
}

@media (max-width: 560px) {
  .shop-filters {
    flex-wrap: wrap;
  }

  .shop-search {
    width: 100%;
  }

  .goods-card {
    grid-template-columns: 56px minmax(0, 1fr);
  }

  .goods-card__buy {
    grid-column: 1 / -1;
    flex-direction: row;
    align-items: center;
    justify-content: flex-end;
  }
}
</style>
