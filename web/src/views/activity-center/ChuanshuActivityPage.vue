<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import api, { getApiErrorMessage } from '@/api'
import ActivityHeader from '@/components/activity/ActivityHeader.vue'
import ActivityShell from '@/components/activity/ActivityShell.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { useToastStore } from '@/stores/toast'
import { useAccountStore } from '@/stores/account'

interface TravelStack { itemId: number, name: string, count: number, kind?: 'food' | 'toy' | 'other' }
interface TravelDepartConfig { autoDepart: boolean, foodId: number, gearId: number, petId?: number, autoInvite?: boolean, inviteMaxCount?: number, autoBuyFood?: boolean, autoBuyFoodGoodsId?: number }
interface TravelDogSkill { id: number, name: string, desc: string }
interface TravelDogAbility { speed: number, skills: TravelDogSkill[], summary: string }
interface TravelPet { petId: number, name: string, status: number | null, statusText: string, resting?: boolean, restEndAt?: number | null, restRemainSec?: number, available: boolean, canDepart?: boolean, unknownStatus: boolean, ability?: TravelDogAbility | null }
interface TravelVisitedCity { cityId: number, name: string, desc: string, unlockedAt: number | null, visitCount: number }
interface TravelHistoryReward { itemId: number, name: string, count: number }
interface TravelHistoryRecord { id: string, departedAt: number, source: 'manual' | 'auto', petId: number, petName: string, foodId: number, foodName: string, gearId: number, gearName: string, expectedReturnAt: number | null, invited: boolean, inviteCount: number, settledAt: number | null, rewards: TravelHistoryReward[], status: 'traveling' | 'settled' }
interface TravelInviteCandidate { gid: number, name: string, invited: boolean }
interface TravelInviteState { sentCount: number, invitableCount: number, canInvite: boolean, windowRemainSec: number, candidates?: TravelInviteCandidate[] }
interface ChuanshuStatus {
  title: string
  activityId: string
  startTime: number | null
  endTime: number | null
  active: boolean
  autoEnabled: boolean
  departConfig?: TravelDepartConfig
  unlockLevel: number
  playerLevel: number
  pass: { tierCount: number, claimedCount: number, claimableCount: number, unlockedCount: number } | null
  travel: {
    state: 'idle' | 'preparing' | 'traveling' | 'returned'
    petCount: number
    departedAt: number | null
    returnAt: number | null
    initialItemsClaimable: boolean
    returnClaimPending?: boolean
    pendingSettleRewards?: Array<TravelStack & { rewardType?: number }>
    placedFood: TravelStack | null
    placedGear: TravelStack | null
    bag: TravelStack[]
    pets?: TravelPet[]
    pendingPetCards?: Array<{ petId: number, name: string }>
    travelId?: string
    invite?: TravelInviteState
    visitedCities?: TravelVisitedCity[]
    history?: TravelHistoryRecord[]
    explorerLevel?: TravelExplorerLevel | null
    shop?: TravelShopGoods[]
    map?: TravelMapInfo | null
    cardBook?: TravelCardBook | null
    diaries?: TravelDiary[]
    diariesError?: string
  } | null
  travelError: string
  returnClaimSupported: boolean
}

// ===== 2026-12-21：探险等级、旅行商店、游历地图、旅游纪念、旅行日记 =====
interface TravelShopGoods { goodsId: number, itemId: number, name: string, price: number, goldFood: boolean, currencyText: string, unlocked: boolean, unlockLevel: number, bagCount: number, canBuy: boolean }
interface TravelExplorerLevel { level: number, exp: number, bonus: number, bonusKnown: boolean, bonusPercent: number, bonusText: string }
interface TravelMapCityCard { cardId: number, name: string }
interface TravelMapCity { cityId: number, name: string, desc: string, unlocked: boolean, unlockedAt: number | null, visitCount: number, isNew: boolean, cards: TravelMapCityCard[] }
interface TravelMapInfo { cities: TravelMapCity[], total: number, unlockedCount: number, newCount: number, error?: string }
interface TravelCardBookCard { cardId: number, name: string, count: number, isNew: boolean, obtainedAt: number | null, petId: number, petName: string, companionPetId: number, companionPetName: string }
interface TravelCardBook { bookId: number, cards: TravelCardBookCard[], collected: number, totalCards: number | null, newCount: number, error?: string }
interface TravelDiaryReward { type: number, kind: string, itemId: number, name: string, count: number }
interface TravelDiary { id: number, time: number | null, dateText: string, weather: string, content: string, areaName: string, spotName: string, petId: number, petName: string, companionName: string, rewards: TravelDiaryReward[] }

const emit = defineEmits<{ back: [] }>()
const accountStore = useAccountStore()
const { currentAccountId } = storeToRefs(accountStore)
const status = ref<ChuanshuStatus | null>(null)
const loading = ref(false)
const error = ref('')
let sequence = 0
const toast = useToastStore()

const explorerLevel = computed(() => status.value?.travel?.explorerLevel || null)
const shopGoods = computed(() => status.value?.travel?.shop || [])
const travelMap = computed(() => status.value?.travel?.map || null)
const mapCities = computed(() => travelMap.value?.cities || [])
const cardBook = computed(() => status.value?.travel?.cardBook || null)
const diaries = computed(() => status.value?.travel?.diaries || [])
const diariesError = computed(() => status.value?.travel?.diariesError || '')

const GOLD_FOOD_CHOICES = [
  { label: '已解锁的最高档金币食物', value: 0 },
  { label: '宠物香肠（探险 1 级）', value: 30001 },
  { label: '红薯干（探险 6 级）', value: 30005 },
  { label: '大鸡腿（探险 11 级）', value: 30009 },
  { label: '奶酪（探险 16 级）', value: 30013 },
  { label: '肉干（探险 21 级）', value: 30017 },
]
const autoBuyFood = ref(true)
const autoBuyFoodGoodsId = ref<number>(0)
const autoBuyFoodOptions = computed(() => {
  const shop = shopGoods.value
  return GOLD_FOOD_CHOICES.map((choice) => {
    if (choice.value === 0)
      return choice
    const goods = shop.find(item => item.goodsId === choice.value)
    return goods ? { label: `${goods.name}（探险 ${goods.unlockLevel} 级${goods.unlocked ? '' : '，未解锁'}）`, value: choice.value } : choice
  })
})

const shopCounts = ref<Record<number, number>>({})
const buyingGoodsId = ref<number>(0)
const shopMessage = ref('')
const shopOk = ref(false)
function shopCount(goodsId: number): number {
  const n = Math.floor(Number(shopCounts.value[goodsId]) || 1)
  return Math.max(1, Math.min(99, n))
}
function setShopCount(goodsId: number, value: unknown) {
  shopCounts.value = { ...shopCounts.value, [goodsId]: Math.max(1, Math.min(99, Math.floor(Number(value) || 1))) }
}
function shopStateText(goods: TravelShopGoods): string {
  if (!goods.goldFood)
    return '非金币商品（需游戏内购买）'
  if (!goods.unlocked)
    return `探险 ${goods.unlockLevel} 级解锁`
  return ''
}

async function buyGoods(goods: TravelShopGoods) {
  const id = String(currentAccountId.value || '')
  if (!id || buyingGoodsId.value || !goods.canBuy)
    return
  buyingGoodsId.value = goods.goodsId
  shopMessage.value = ''
  try {
    const response = await api.post('/api/activity-center/chuanshu/buy-goods', { goodsId: goods.goodsId, count: shopCount(goods.goodsId) }, { headers: { 'x-account-id': id }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(response.data?.error || '购买失败')
    const data = response.data.data || {}
    shopOk.value = !!data.bought
    shopMessage.value = data.message || (data.bought ? '购买成功' : '购买失败')
    if (data.bought)
      toast.success(shopMessage.value)
    else
      toast.warning(shopMessage.value)
    if (data.status)
      status.value = data.status
    else
      await load()
    syncManualSelection()
  }
  catch (cause: any) {
    shopOk.value = false
    shopMessage.value = getApiErrorMessage(cause, '购买失败')
    toast.error(shopMessage.value)
  }
  finally {
    buyingGoodsId.value = 0
  }
}

const clearingRedDot = ref('')

const claimingReturn = ref(false)
const claimReturnMessage = ref('')
const claimReturnOk = ref(false)
const pendingSettleRewards = computed(() => status.value?.travel?.pendingSettleRewards || [])
const returnClaimPending = computed(() => status.value?.travel?.state === 'returned')
const pendingSettleText = computed(() => pendingSettleRewards.value.map(item => item.name + ' ×' + item.count).join('、'))

async function claimReturnReward() {
  const id = String(currentAccountId.value || '')
  if (!id || claimingReturn.value)
    return
  claimingReturn.value = true
  claimReturnMessage.value = ''
  try {
    const response = await api.post('/api/activity-center/chuanshu/claim-return', {}, { headers: { 'x-account-id': id }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(response.data?.error || '领取失败')
    const data = response.data.data || {}
    claimReturnOk.value = !!data.claimed
    claimReturnMessage.value = data.message || (data.claimed ? '已领取返程旅行奖励' : '领取失败')
    if (data.claimed)
      toast.success(claimReturnMessage.value)
    else
      toast.warning(claimReturnMessage.value)
    if (data.status)
      status.value = data.status
    else
      await load()
    syncManualSelection()
  }
  catch (cause: any) {
    claimReturnOk.value = false
    claimReturnMessage.value = getApiErrorMessage(cause, '领取失败')
    toast.error(claimReturnMessage.value)
  }
  finally {
    claimingReturn.value = false
  }
}
async function clearRedDot(kind: 'map' | 'diary' | 'cards', id?: number) {
  const accountId = String(currentAccountId.value || '')
  if (!accountId || clearingRedDot.value)
    return
  clearingRedDot.value = kind
  try {
    const response = await api.post('/api/activity-center/chuanshu/clear-red-dot', { kind, ...(id ? { id } : {}) }, { headers: { 'x-account-id': accountId }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(response.data?.error || '清除失败')
    const data = response.data.data || {}
    if (data.cleared)
      toast.success(data.message || '已清除')
    else
      toast.warning(data.message || '清除失败')
    if (data.status)
      status.value = data.status
    else
      await load()
  }
  catch (cause: any) {
    toast.error(getApiErrorMessage(cause, '清除失败'))
  }
  finally {
    clearingRedDot.value = ''
  }
}

const fullDateFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
function diaryPlace(diary: TravelDiary): string {
  if (diary.spotName && diary.areaName && diary.spotName !== diary.areaName)
    return `${diary.areaName} → ${diary.spotName}`
  return diary.spotName || diary.areaName || ''
}
function diaryRewardText(reward: TravelDiaryReward): string {
  return reward.type === 5 ? `探险经验 +${reward.count}` : `${reward.name} ×${reward.count}`
}

// 手动出发：选择携带的食物（必选）与玩具（0 = 不带）
const manualFoodId = ref<number>(0)
const manualGearId = ref<number>(0)
const manualPetId = ref<number>(0)
const departing = ref(false)
const departMessage = ref('')
const departOk = ref(false)

// 自动出发配置（账号级）：foodId 0 = 自动；gearId -1 = 自动，0 = 不带，>0 = 指定
const autoDepart = ref(true)
const autoFoodId = ref<number>(0)
const autoGearId = ref<number>(-1)
// petId 0 = 自动选择空闲宠物，>0 = 指定宠物
const autoPetId = ref<number>(0)
const autoInvite = ref(false)
const inviteMaxCount = ref<number>(5)
const savingDepart = ref(false)
const inviting = ref(false)
const selectedInviteGids = ref<number[]>([])
const randomInviteCount = ref<number>(5)
const inviteMessage = ref('')
const inviteOk = ref(false)

const inviteMaxOptions = [
  { label: '最多 1 位好友', value: 1 },
  { label: '最多 3 位好友', value: 3 },
  { label: '最多 5 位好友', value: 5 },
  { label: '最多 10 位好友', value: 10 },
  { label: '最多 20 位好友', value: 20 },
]

function formatRemain(sec?: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  if (s <= 0) return ''
  if (s < 60) return `${s}秒`
  const h = Math.floor(s / 3600)
  const m = Math.ceil((s % 3600) / 60)
  if (h <= 0) return `${m}分钟`
  if (m === 60) return `${h + 1}小时`
  return m > 0 ? `${h}小时${m}分钟` : `${h}小时`
}

function petStateLabel(pet: TravelPet): string {
  if (pet.resting) {
    const remain = formatRemain(pet.restRemainSec)
    return remain ? `休息中（剩余 ${remain}）` : '休息中'
  }
  return pet.statusText || (pet.available ? '空闲' : '未知')
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' })
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

const periodText = computed(() => {
  const s = status.value
  if (!s)
    return ''
  const start = s.startTime ? dateFormatter.format(s.startTime) : ''
  const end = s.endTime ? dateFormatter.format(s.endTime) : ''
  return start && end ? start + ' — ' + end : ''
})

const travelStateText = computed(() => {
  const state = status.value?.travel?.state
  return ({ idle: '空闲，等待出发', preparing: '已放好物品，准备出发', traveling: '旅行中', returned: '已返程，等待领取旅行奖励' } as Record<string, string>)[state || ''] || '未知'
})

const bagText = computed(() => {
  const bag = status.value?.travel?.bag || []
  return bag.length ? bag.map(item => item.name + ' ×' + item.count).join('、') : '空'
})

const placedText = computed(() => {
  const travel = status.value?.travel
  if (!travel || (!travel.placedFood && !travel.placedGear))
    return ''
  return [travel.placedFood, travel.placedGear].filter(Boolean).map(item => item!.name).join(' + ')
})

const travelBag = computed(() => status.value?.travel?.bag || [])
const isFood = (item: TravelStack) => item.kind ? item.kind === 'food' : item.itemId >= 8010000 && item.itemId < 8020000
const isToy = (item: TravelStack) => item.kind ? item.kind === 'toy' : item.itemId >= 70110000 && item.itemId < 70120000
const bagFoods = computed(() => travelBag.value.filter(item => isFood(item) && item.count > 0))
const bagToys = computed(() => travelBag.value.filter(item => isToy(item) && item.count > 0))
const travelPets = computed(() => status.value?.travel?.pets || [])
const availablePets = computed(() => travelPets.value.filter(pet => pet.available))
const canDepart = computed(() => status.value?.travel?.state === 'idle' && !departing.value && (travelPets.value.length === 0 || availablePets.value.length > 0))

const travelHistory = computed(() => status.value?.travel?.history || [])
const inviteState = computed(() => status.value?.travel?.invite || null)

const manualPetOptions = computed(() => travelPets.value.map(pet => {
  const abilityText = pet.ability?.summary ? `${pet.ability.summary} · ` : ''
  return {
    label: `${pet.name}（${abilityText}${petStateLabel(pet)}）`,
    value: pet.petId,
    disabled: !pet.available,
  }
}))
const autoPetOptions = computed(() => {
  const options: { label: string, value: number, disabled?: boolean }[] = [
    { label: '不指定（随机派空闲的狗）', value: 0 },
    ...travelPets.value.map(pet => {
      const abilityText = pet.ability?.summary ? `${pet.ability.summary}` : ''
      const statusPart = pet.available ? '' : ` · 当前${petStateLabel(pet)}`
      const detail = [abilityText, statusPart.replace(/^ · /, '')].filter(Boolean).join(' · ')
      return { label: detail ? `${pet.name}（${detail}）` : pet.name, value: pet.petId }
    }),
  ]
  if (autoPetId.value > 0 && !options.some(option => option.value === autoPetId.value))
    options.push({ label: `宠物 #${autoPetId.value}（当前列表中没有）`, value: autoPetId.value })
  return options
})

const manualFoodOptions = computed(() => bagFoods.value.map(item => ({ label: `${item.name} ×${item.count}`, value: item.itemId })))
const manualGearOptions = computed(() => [
  { label: '不带玩具', value: 0 },
  ...bagToys.value.map(item => ({ label: `${item.name} ×${item.count}`, value: item.itemId })),
])

function withSaved(options: { label: string, value: number }[], savedId: number, bag: TravelStack[], emptyText: string) {
  if (savedId > 0 && !options.some(option => option.value === savedId)) {
    const known = travelBag.value.find(item => item.itemId === savedId)
    options.push({ label: `${known?.name || `物品 #${savedId}`}（${bag.length ? '已用完' : emptyText}）`, value: savedId })
  }
  return options
}
const autoFoodOptions = computed(() => withSaved(
  [{ label: '自动（背包里第一个食物）', value: 0 }, ...bagFoods.value.map(item => ({ label: `${item.name} ×${item.count}`, value: item.itemId }))],
  autoFoodId.value, bagFoods.value, '背包中没有',
))
const autoGearOptions = computed(() => withSaved(
  [{ label: '自动（有玩具就带第一个）', value: -1 }, { label: '不带玩具', value: 0 }, ...bagToys.value.map(item => ({ label: `${item.name} ×${item.count}`, value: item.itemId }))],
  autoGearId.value, bagToys.value, '背包中没有',
))

function applyDepartConfig(cfg?: TravelDepartConfig) {
  autoDepart.value = cfg ? cfg.autoDepart !== false : true
  autoFoodId.value = Number(cfg?.foodId) || 0
  autoGearId.value = cfg && Number.isFinite(Number(cfg.gearId)) ? Number(cfg.gearId) : -1
  autoPetId.value = Number(cfg?.petId) > 0 ? Number(cfg?.petId) : 0
  autoInvite.value = !!cfg?.autoInvite
  inviteMaxCount.value = Number(cfg?.inviteMaxCount) > 0 ? Number(cfg?.inviteMaxCount) : 5
  randomInviteCount.value = inviteMaxCount.value
  autoBuyFood.value = cfg ? cfg.autoBuyFood !== false : true
  autoBuyFoodGoodsId.value = Number(cfg?.autoBuyFoodGoodsId) > 0 ? Number(cfg?.autoBuyFoodGoodsId) : 0
}

function syncManualSelection() {
  const foods = bagFoods.value
  if (!foods.some(item => item.itemId === manualFoodId.value)) {
    const preferred = foods.find(item => item.itemId === autoFoodId.value)
    manualFoodId.value = preferred ? preferred.itemId : (foods[0]?.itemId || 0)
  }
  if (manualGearId.value > 0 && !bagToys.value.some(item => item.itemId === manualGearId.value))
    manualGearId.value = 0
  const pets = availablePets.value
  if (!pets.some(pet => pet.petId === manualPetId.value)) {
    const preferred = pets.find(pet => pet.petId === autoPetId.value)
    manualPetId.value = preferred ? preferred.petId : (pets[0]?.petId || 0)
  }
}

async function departNow() {
  const id = String(currentAccountId.value || '')
  if (!id || departing.value)
    return
  if (!manualFoodId.value) {
    departOk.value = false
    departMessage.value = '请先选择要携带的食物'
    return
  }
  departing.value = true
  departMessage.value = ''
  try {
    const response = await api.post('/api/activity-center/chuanshu/depart', {
      foodId: manualFoodId.value,
      gearId: manualGearId.value,
      petId: manualPetId.value,
    }, { headers: { 'x-account-id': id }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(response.data?.error || '出发失败')
    const data = response.data.data || {}
    departOk.value = !!data.departed
    departMessage.value = data.message || (data.departed ? '宠物已出发旅行' : '出发失败')
    if (data.departed)
      toast.success(departMessage.value)
    else
      toast.warning(departMessage.value)
    if (data.status)
      status.value = data.status
    else
      await load()
    syncManualSelection()
  }
  catch (cause: any) {
    departOk.value = false
    departMessage.value = getApiErrorMessage(cause, '出发失败')
    toast.error(departMessage.value)
  }
  finally {
    departing.value = false
  }
}

async function saveDepartConfig() {
  const id = String(currentAccountId.value || '')
  if (!id || savingDepart.value)
    return
  savingDepart.value = true
  try {
    const response = await api.post('/api/settings/save', {
      travelDepart: { autoDepart: !!autoDepart.value, foodId: Number(autoFoodId.value) || 0, gearId: Number(autoGearId.value), petId: Number(autoPetId.value) || 0, autoInvite: !!autoInvite.value, inviteMaxCount: Number(inviteMaxCount.value) || 5, autoBuyFood: !!autoBuyFood.value, autoBuyFoodGoodsId: Number(autoBuyFoodGoodsId.value) || 0 },
    }, { headers: { 'x-account-id': id } })
    const saved = response.data?.data?.settings?.travelDepart || response.data?.data?.travelDepart
    if (saved)
      applyDepartConfig(saved)
    toast.success('自动出发设置已保存')
  }
  catch (cause: any) {
    toast.error(getApiErrorMessage(cause, '保存自动出发设置失败'))
  }
  finally {
    savingDepart.value = false
  }
}

const inviteCandidates = computed(() => inviteState.value?.candidates || [])
const invitableCandidates = computed(() => inviteCandidates.value.filter(item => !item.invited))

function pruneInviteSelection() {
  const allowed = new Set(invitableCandidates.value.map(item => item.gid))
  selectedInviteGids.value = selectedInviteGids.value.filter(gid => allowed.has(gid))
}

function toggleInviteFriend(gid: number) {
  selectedInviteGids.value = selectedInviteGids.value.includes(gid)
    ? selectedInviteGids.value.filter(item => item !== gid)
    : [...selectedInviteGids.value, gid]
}

async function inviteFriendsNow(mode: 'selected' | 'random') {
  const id = String(currentAccountId.value || '')
  if (!id || inviting.value)
    return
  if (mode === 'selected' && selectedInviteGids.value.length === 0) {
    inviteOk.value = false
    inviteMessage.value = '请先勾选要邀请的好友'
    return
  }
  inviting.value = true
  inviteMessage.value = ''
  try {
    const body = mode === 'selected'
      ? { gids: [...selectedInviteGids.value] }
      : { mode: 'random', maxCount: Math.max(1, Math.floor(Number(randomInviteCount.value) || Number(inviteMaxCount.value) || 5)) }
    const response = await api.post('/api/activity-center/chuanshu/invite', body, { headers: { 'x-account-id': id }, skipErrorToast: true } as any)
    if (!response.data?.ok)
      throw new Error(response.data?.error || '发送同行邀请失败')
    const data = response.data.data || {}
    inviteOk.value = !!data.invited
    inviteMessage.value = data.message || (data.invited ? '已发送同行邀请' : '未能发送同行邀请')
    if (data.invited)
      toast.success(inviteMessage.value)
    else
      toast.warning(inviteMessage.value)
    if (data.status)
      status.value = data.status
    else
      await load()
    if (data.invited)
      selectedInviteGids.value = []
    pruneInviteSelection()
  }
  catch (cause: any) {
    inviteOk.value = false
    inviteMessage.value = getApiErrorMessage(cause, '发送同行邀请失败')
    toast.error(inviteMessage.value)
  }
  finally {
    inviting.value = false
  }
}

async function load() {
  const id = String(currentAccountId.value || '')
  const version = ++sequence
  if (!id) {
    status.value = null
    return
  }
  loading.value = true
  error.value = ''
  try {
    const response = await api.get('/api/activity-center/chuanshu', { headers: { 'x-account-id': id }, skipErrorToast: true } as any)
    if (version !== sequence)
      return
    if (!response.data?.ok)
      throw new Error(response.data?.error || '读取川蜀纪行失败')
    status.value = response.data.data
    applyDepartConfig(response.data.data?.departConfig)
    syncManualSelection()
  }
  catch (cause: any) {
    if (version === sequence)
      error.value = getApiErrorMessage(cause, '读取川蜀纪行失败')
  }
  finally {
    if (version === sequence)
      loading.value = false
  }
}

watch(currentAccountId, () => {
  status.value = null
  departMessage.value = ''
  inviteMessage.value = ''
  selectedInviteGids.value = []
  manualFoodId.value = 0
  manualGearId.value = 0
  manualPetId.value = 0
  void load()
})
onMounted(() => void load())
</script>

<template>
  <ActivityShell theme="day">
    <div class="activity-center">
      <ActivityHeader
        title="川蜀纪行"
        :remaining="periodText"
        :loading="loading"
        show-refresh
        @back="emit('back')"
        @refresh="load"
      />
      <div v-if="!currentAccountId" class="activity-state detail-state">
        <strong>请先选择账号</strong><span>活动数据按当前账号加载</span>
      </div>
      <div v-else-if="loading && !status" class="activity-state detail-state">
        <div class="activity-spinner" /><strong>正在加载川蜀纪行</strong>
      </div>
      <template v-else>
        <div v-if="error" class="activity-message" role="status">
          <span>{{ error }}</span><button type="button" :disabled="loading" @click="load">
            重试
          </button>
        </div>
        <main v-if="status" class="activity-content gameplay-content chuanshu-page" data-testid="chuanshu-detail">
          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-explorer-level">
            <div class="chuanshu-card__head">
              <strong>探险等级</strong>
              <span v-if="explorerLevel" class="chuanshu-badge">Lv.{{ explorerLevel.level }}</span>
            </div>
            <dl v-if="explorerLevel" class="chuanshu-grid chuanshu-grid--3">
              <div><dt>探险等级</dt><dd>{{ explorerLevel.level }}</dd></div>
              <div><dt>当前经验</dt><dd>{{ explorerLevel.exp }}</dd></div>
              <div><dt>等级加成</dt><dd class="chuanshu-grid__small">{{ explorerLevel.bonusText }}</dd></div>
            </dl>
            <p v-else class="chuanshu-muted">
              暂未读取到探险等级。
            </p>
          </section>

          <section class="chuanshu-card">
            <div class="chuanshu-card__head">
              <strong>自动控制</strong>
              <span class="chuanshu-badge" :class="status.autoEnabled ? 'on' : 'off'">{{ status.autoEnabled ? '已开启' : '已关闭' }}</span>
            </div>
            <p>自动领取初始道具和通行证奖励，宠物空闲时放置食物与玩具出发旅行。</p>
            <p class="chuanshu-muted">
              开关在「策略 → 活动设置 → 川蜀纪行」。
            </p>
          </section>

          <section class="chuanshu-card">
            <div class="chuanshu-card__head">
              <strong>纪行通行证</strong>
              <span class="chuanshu-badge" :class="status.active ? 'on' : 'off'">{{ status.active ? '进行中' : '未开放' }}</span>
            </div>
            <dl v-if="status.pass" class="chuanshu-grid">
              <div><dt>档位</dt><dd>{{ status.pass.tierCount }}</dd></div>
              <div><dt>已解锁</dt><dd>{{ status.pass.unlockedCount }}</dd></div>
              <div><dt>已领取</dt><dd>{{ status.pass.claimedCount }}</dd></div>
              <div><dt>可领取</dt><dd>{{ status.pass.claimableCount }}</dd></div>
            </dl>
            <p v-else class="chuanshu-muted">
              当前账号的活动列表里没有找到川蜀纪行通行证。
            </p>
          </section>

          <section class="chuanshu-card">
            <div class="chuanshu-card__head">
              <strong>宠物旅行</strong>
              <span v-if="status.travel" class="chuanshu-badge">{{ travelStateText }}</span>
            </div>
            <p v-if="status.playerLevel > 0 && status.playerLevel < status.unlockLevel" class="chuanshu-muted">
              {{ status.unlockLevel }} 级解锁宠物旅行，当前 {{ status.playerLevel }} 级。
            </p>
            <p v-if="status.travelError" class="chuanshu-muted">
              {{ status.travelError }}
            </p>
            <dl v-if="status.travel" class="chuanshu-list">
              <div v-if="status.travel.returnAt && status.travel.state !== 'idle'">
                <dt>预计返程</dt><dd>{{ timeFormatter.format(status.travel.returnAt) }}</dd>
              </div>
              <div v-if="placedText">
                <dt>已放置</dt><dd>{{ placedText }}</dd>
              </div>
              <div>
                <dt>初始道具</dt><dd>{{ status.travel.initialItemsClaimable ? '可领取' : '已领取' }}</dd>
              </div>
              <div>
                <dt>旅行背包</dt><dd>{{ bagText }}</dd>
              </div>
            </dl>
            <div v-if="status.travel && travelPets.length" class="chuanshu-pets" data-testid="travel-pets">
              <div class="chuanshu-depart__title">
                宠物列表
              </div>
              <ul class="chuanshu-pets__list">
                <li v-for="pet in travelPets" :key="pet.petId" :class="{ available: pet.available, resting: pet.resting }">
                  <div class="chuanshu-pets__head">
                    <span class="chuanshu-pets__name">{{ pet.name }}</span>
                    <span class="chuanshu-pets__state">{{ petStateLabel(pet) }}</span>
                  </div>
                  <div v-if="pet.ability" class="chuanshu-pets__ability">
                    <span>速度 {{ pet.ability.speed }}</span>
                    <span v-for="skill in pet.ability.skills" :key="skill.id" class="chuanshu-skill">
                      {{ skill.name }}：{{ skill.desc }}
                    </span>
                  </div>
                </li>
              </ul>
              <p v-if="travelPets.some(pet => pet.unknownStatus)" class="chuanshu-muted">
                存在尚未确认的宠物状态，这类宠物暂不会被派出。
              </p>
            </div>
            <p v-if="status.travel?.pendingPetCards?.length" class="chuanshu-muted" data-testid="travel-pending-pet-cards">
              背包里有尚未激活的宠物卡：{{ status.travel.pendingPetCards.map(card => card.name).join('、') }}，自动激活失败，请到宠物页手动激活后才能派出旅行。
            </p>

            <div v-if="status.travel" class="chuanshu-depart" data-testid="travel-manual-depart">
              <div class="chuanshu-depart__title">
                手动出发
              </div>
              <div class="chuanshu-depart__row">
                <BaseSelect
                  v-model="manualPetId"
                  label="选择宠物"
                  :options="manualPetOptions"
                  :disabled="!canDepart || !availablePets.length"
                  placeholder="没有空闲宠物"
                  data-testid="travel-manual-pet"
                />
              </div>
              <div class="chuanshu-depart__row">
                <BaseSelect
                  v-model="manualFoodId"
                  label="携带食物"
                  :options="manualFoodOptions"
                  :disabled="!canDepart || !manualFoodOptions.length"
                  placeholder="背包里没有旅行食物"
                  data-testid="travel-manual-food"
                />
                <BaseSelect
                  v-model="manualGearId"
                  label="携带玩具"
                  :options="manualGearOptions"
                  :disabled="!canDepart"
                  data-testid="travel-manual-gear"
                />
              </div>
              <div class="chuanshu-depart__actions">
                <BaseButton
                  variant="primary"
                  size="sm"
                  :loading="departing"
                  :disabled="!canDepart || !manualFoodId"
                  data-testid="travel-depart-button"
                  @click="departNow"
                >
                  手动出发
                </BaseButton>
                <span v-if="status.travel.state !== 'idle'" class="chuanshu-muted">宠物当前{{ travelStateText }}，空闲时才能出发。</span>
                <span v-else-if="!manualFoodOptions.length" class="chuanshu-muted">旅行背包里没有食物，暂时无法出发。</span>
              </div>
              <p v-if="departMessage" class="chuanshu-depart__msg" :class="departOk ? 'ok' : 'bad'" role="status">
                {{ departMessage }}
              </p>
            </div>

            <div class="chuanshu-depart" data-testid="travel-auto-depart">
              <div class="chuanshu-depart__title">
                自动出发
                <BaseSwitch v-model="autoDepart" label="" />
              </div>
              <p class="chuanshu-muted">
                开启后，宠物空闲时由「川蜀纪行自动控制」按下面选择的物品自动出发；关闭后只领取奖励，出发需手动操作。{{
                  status.autoEnabled ? '' : '当前「川蜀纪行自动控制」已关闭，自动出发不会执行。' }}
              </p>
              <div class="chuanshu-depart__row">
                <BaseSelect v-model="autoFoodId" label="自动出发携带食物" :options="autoFoodOptions" data-testid="travel-auto-food" />
                <BaseSelect v-model="autoGearId" label="自动出发携带玩具" :options="autoGearOptions" data-testid="travel-auto-gear" />
                <BaseSelect v-model="autoPetId" label="优先旅行的狗" :options="autoPetOptions" data-testid="travel-auto-pet" />
                <BaseSelect v-model="inviteMaxCount" label="单次最多邀请人数" :options="inviteMaxOptions" data-testid="travel-invite-max" />
              </div>
              <div class="chuanshu-depart__subswitch" data-testid="travel-auto-invite">
                <span>旅行中自动随机邀请好友同行（出发 1 小时内）</span>
                <BaseSwitch v-model="autoInvite" label="" />
              </div>
              <p class="chuanshu-muted">
                每 10 分钟检测一次，返程后自动领奖并立刻派下一只出发；设置了「优先旅行的狗」时，优先狗空闲会首先派它，若它正在休息则随机派其他空闲的狗。
              </p>
              <p class="chuanshu-muted">
                指定的食物或玩具用完时不会自动换成别的，会记录日志并等补充后再出发。
              </p>
              <div class="chuanshu-depart__subswitch" data-testid="travel-auto-buy-food">
                <span>没有可用食物时自动花金币购买 1 份金币食物</span>
                <BaseSwitch v-model="autoBuyFood" label="" />
              </div>
              <div v-if="autoBuyFood" class="chuanshu-depart__row">
                <BaseSelect v-model="autoBuyFoodGoodsId" label="自动购买的金币食物" :options="autoBuyFoodOptions" data-testid="travel-auto-buy-goods" />
              </div>
              <p class="chuanshu-muted">
                只购买金币食物（每份 10000 金币），不会购买非金币商品；金币不足等购买失败时 10 分钟后再试。指定了非金币商店出售的食物且已用完时不会自动购买。
              </p>
              <div class="chuanshu-depart__actions">
                <BaseButton variant="secondary" size="sm" :loading="savingDepart" data-testid="travel-auto-save" @click="saveDepartConfig">
                  保存自动出发设置
                </BaseButton>
              </div>
            </div>
            <div v-if="status.travel" class="chuanshu-depart" data-testid="travel-invite-section">
              <div class="chuanshu-depart__title">
                好友同行邀请
                <span v-if="inviteState" class="chuanshu-badge">
                  已邀 {{ inviteState.sentCount }} · 可邀 {{ inviteState.invitableCount }}
                </span>
              </div>
              <p class="chuanshu-muted">
                宠物出发后 1 小时内可邀请好友同行；可以勾选好友手动邀请，也可以随机邀请；自动邀请会随机邀请最多 {{ inviteMaxCount }} 位。游戏每次请求只能邀请 1 位好友，邀请多位时会逐个发送。
                <template v-if="inviteState && inviteState.canInvite && inviteState.windowRemainSec > 0">
                  当前剩余邀请窗口约 {{ formatRemain(inviteState.windowRemainSec) }}。
                </template>
                <template v-else-if="status.travel.state !== 'traveling'">
                  宠物处于旅行中时可发送邀请。
                </template>
                <template v-else>
                  已超过本次旅行的 1 小时邀请窗口。
                </template>
              </p>
              <div v-if="inviteState?.canInvite" class="chuanshu-invite-list" data-testid="travel-invite-candidates">
                <label
                  v-for="friend in inviteCandidates"
                  :key="friend.gid"
                  class="chuanshu-invite-friend"
                  :class="{ invited: friend.invited, checked: selectedInviteGids.includes(friend.gid) }"
                >
                  <input
                    type="checkbox"
                    :checked="selectedInviteGids.includes(friend.gid)"
                    :disabled="friend.invited || inviting"
                    @change="toggleInviteFriend(friend.gid)"
                  >
                  <span>{{ friend.name }}</span>
                  <span v-if="friend.invited" class="chuanshu-muted">已邀请</span>
                </label>
                <p v-if="!inviteCandidates.length" class="chuanshu-muted">
                  当前没有可邀请的好友。
                </p>
              </div>
              <div class="chuanshu-depart__actions">
                <BaseButton
                  variant="primary"
                  size="sm"
                  :loading="inviting"
                  :disabled="!inviteState?.canInvite || selectedInviteGids.length === 0"
                  data-testid="travel-invite-selected-button"
                  @click="inviteFriendsNow('selected')"
                >
                  邀请所选好友{{ selectedInviteGids.length ? `（${selectedInviteGids.length}）` : '' }}
                </BaseButton>
                <label class="chuanshu-invite-count">
                  随机人数
                  <input
                    v-model.number="randomInviteCount"
                    type="number"
                    min="1"
                    max="20"
                    :disabled="inviting"
                    data-testid="travel-invite-random-count"
                  >
                </label>
                <BaseButton
                  variant="secondary"
                  size="sm"
                  :loading="inviting"
                  :disabled="!inviteState?.canInvite"
                  data-testid="travel-invite-random-button"
                  @click="inviteFriendsNow('random')"
                >
                  随机邀请
                </BaseButton>
              </div>
              <p v-if="inviteMessage" class="chuanshu-depart__msg" :class="inviteOk ? 'ok' : 'bad'" role="status">
                {{ inviteMessage }}
              </p>
              <p class="chuanshu-muted">
                注：目前支持发起同行邀请；接受他人同行邀请的协议尚未抓包，暂未开放自动接受。
              </p>
            </div>
            <div v-if="returnClaimPending" class="chuanshu-claim-return" data-testid="travel-claim-return">
              <div class="chuanshu-depart__title">
                返程奖励待领取
              </div>
              <p class="chuanshu-muted">
                {{ pendingSettleText ? '待领奖励：' + pendingSettleText : '宠物已返程，领取后旅行的宠物会进入休息。' }}
              </p>
              <BaseButton
                variant="primary"
                size="sm"
                :loading="claimingReturn"
                :disabled="claimingReturn"
                data-testid="travel-claim-return-button"
                @click="claimReturnReward"
              >
                领取返程奖励
              </BaseButton>
            </div>
            <p v-if="claimReturnMessage" class="chuanshu-depart__msg" :class="claimReturnOk ? 'ok' : 'bad'" role="status">
              {{ claimReturnMessage }}
            </p>
            <p v-if="!status.returnClaimSupported" class="chuanshu-muted">
              返程后的旅行奖励领取协议尚未确认，目前需要在游戏里手动领取。
            </p>
            <p v-else-if="!returnClaimPending && status.travel" class="chuanshu-muted">
              返程奖励由「川蜀纪行自动控制」自动领取；自动控制关闭时，返程后可在这里手动领取。
            </p>
          </section>


          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-shop">
            <div class="chuanshu-card__head">
              <strong>旅行商店</strong>
              <span class="chuanshu-badge">{{ shopGoods.length }} 种</span>
            </div>
            <ul v-if="shopGoods.length" class="chuanshu-shop__list">
              <li v-for="goods in shopGoods" :key="goods.goodsId" class="chuanshu-shop__item" :class="{ locked: !goods.unlocked, premium: !goods.goldFood }">
                <div class="chuanshu-shop__info">
                  <div class="chuanshu-shop__name">
                    {{ goods.name }}
                    <span v-if="!goods.unlocked" class="chuanshu-tag">未解锁</span>
                    <span v-else-if="!goods.goldFood" class="chuanshu-tag premium">非金币</span>
                  </div>
                  <div class="chuanshu-shop__meta">
                    {{ goods.currencyText }} · 背包 ×{{ goods.bagCount }}<template v-if="goods.unlockLevel > 0"> · 探险 {{ goods.unlockLevel }} 级</template>
                  </div>
                </div>
                <div class="chuanshu-shop__buy">
                  <template v-if="goods.canBuy">
                    <input
                      class="chuanshu-shop__count"
                      type="number"
                      min="1"
                      max="99"
                      :value="shopCount(goods.goodsId)"
                      :disabled="!!buyingGoodsId"
                      :aria-label="`购买数量：${goods.name}`"
                      @input="setShopCount(goods.goodsId, ($event.target as HTMLInputElement).value)"
                    >
                    <BaseButton
                      variant="primary"
                      size="sm"
                      :loading="buyingGoodsId === goods.goodsId"
                      :disabled="!!buyingGoodsId"
                      :data-testid="`travel-shop-buy-${goods.goodsId}`"
                      @click="buyGoods(goods)"
                    >
                      购买
                    </BaseButton>
                  </template>
                  <span v-else class="chuanshu-muted chuanshu-shop__state">{{ shopStateText(goods) }}</span>
                </div>
              </li>
            </ul>
            <p v-else class="chuanshu-muted">
              暂未读取到旅行商店商品。
            </p>
            <p v-if="shopMessage" class="chuanshu-depart__msg" :class="shopOk ? 'ok' : 'bad'" role="status">
              {{ shopMessage }}
            </p>
            <p class="chuanshu-muted">
              仅金币食物可在此购买；标价非金币的商品请在游戏内购买。
            </p>
          </section>

          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-map">
            <div class="chuanshu-card__head">
              <strong>游历地图</strong>
              <span class="chuanshu-head-actions">
                <span v-if="travelMap" class="chuanshu-badge">已解锁 {{ travelMap.unlockedCount }}/{{ travelMap.total }}</span>
                <BaseButton
                  v-if="travelMap && travelMap.newCount > 0"
                  variant="secondary"
                  size="sm"
                  :loading="clearingRedDot === 'map'"
                  data-testid="travel-map-clear"
                  @click="clearRedDot('map', mapCities.find(city => city.isNew)?.cityId)"
                >
                  清除新标记
                </BaseButton>
              </span>
            </div>
            <p v-if="travelMap?.error" class="chuanshu-muted">
              {{ travelMap.error }}
            </p>
            <ul v-if="mapCities.length" class="chuanshu-map__list">
              <li v-for="city in mapCities" :key="city.cityId" class="chuanshu-map__item" :class="{ locked: !city.unlocked }">
                <div class="chuanshu-map__top">
                  <span class="chuanshu-map__name">
                    {{ city.name }}
                    <span v-if="city.isNew" class="chuanshu-tag new">新</span>
                  </span>
                  <span class="chuanshu-muted">
                    <template v-if="city.unlocked">到访 {{ city.visitCount }} 次<template v-if="city.unlockedAt"> · {{ fullDateFormatter.format(city.unlockedAt) }}</template></template>
                    <template v-else>未解锁</template>
                  </span>
                </div>
                <div v-if="city.cards.length" class="chuanshu-cities__tags">
                  <span v-for="card in city.cards" :key="card.cardId" class="chuanshu-city-tag">{{ card.name }}</span>
                </div>
              </li>
            </ul>
            <p v-else-if="!travelMap?.error" class="chuanshu-muted">
              暂未读取到游历地图。
            </p>
          </section>

          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-cardbook">
            <div class="chuanshu-card__head">
              <strong>旅游纪念</strong>
              <span class="chuanshu-head-actions">
                <span v-if="cardBook" class="chuanshu-badge">已收集 {{ cardBook.collected }}<template v-if="cardBook.totalCards">/{{ cardBook.totalCards }}</template><template v-if="cardBook.newCount"> · 新 {{ cardBook.newCount }}</template></span>
                <BaseButton
                  v-if="cardBook && cardBook.newCount > 0"
                  variant="secondary"
                  size="sm"
                  :loading="clearingRedDot === 'cards'"
                  data-testid="travel-cardbook-clear"
                  @click="clearRedDot('cards')"
                >
                  清除新卡标记
                </BaseButton>
              </span>
            </div>
            <p class="chuanshu-muted">
              四川图册
            </p>
            <p v-if="cardBook?.error" class="chuanshu-muted">
              {{ cardBook.error }}
            </p>
            <ul v-if="cardBook && cardBook.cards.length" class="chuanshu-cards__list">
              <li v-for="card in cardBook.cards" :key="card.cardId" class="chuanshu-cards__item" :class="{ new: card.isNew }">
                <div class="chuanshu-map__top">
                  <span class="chuanshu-map__name">
                    {{ card.name }}
                    <span v-if="card.count > 1" class="chuanshu-muted">×{{ card.count }}</span>
                    <span v-if="card.isNew" class="chuanshu-tag new">新</span>
                  </span>
                  <span v-if="card.obtainedAt" class="chuanshu-muted">{{ fullDateFormatter.format(card.obtainedAt) }}</span>
                </div>
                <div v-if="card.petName" class="chuanshu-muted">
                  {{ card.petName }} 带回<template v-if="card.companionPetName"> · 同行 {{ card.companionPetName }}</template>
                </div>
              </li>
            </ul>
            <p v-else-if="!cardBook?.error" class="chuanshu-muted">
              还没有收集到纪念卡。
            </p>
          </section>

          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-diaries">
            <div class="chuanshu-card__head">
              <strong>旅行日记</strong>
              <span class="chuanshu-head-actions">
                <span class="chuanshu-badge">{{ diaries.length }} 篇</span>
                <BaseButton
                  v-if="diaries.length"
                  variant="secondary"
                  size="sm"
                  :loading="clearingRedDot === 'diary'"
                  data-testid="travel-diaries-clear"
                  @click="clearRedDot('diary', diaries[0]?.id)"
                >
                  标记已读
                </BaseButton>
              </span>
            </div>
            <p v-if="diariesError" class="chuanshu-muted">
              {{ diariesError }}
            </p>
            <ul v-if="diaries.length" class="chuanshu-history__list">
              <li v-for="diary in diaries" :key="diary.id" class="chuanshu-history__item">
                <div class="chuanshu-history__top">
                  <span class="chuanshu-history__pet">
                    #{{ diary.id }} {{ diary.dateText || (diary.time ? fullDateFormatter.format(diary.time) : '') }}
                    <span v-if="diary.weather" class="chuanshu-tag">{{ diary.weather }}</span>
                  </span>
                  <span class="chuanshu-muted">{{ diaryPlace(diary) }}</span>
                </div>
                <div class="chuanshu-history__meta">
                  {{ diary.petName || '宠物' }}<template v-if="diary.companionName"> · 同行 {{ diary.companionName }}</template>
                </div>
                <p class="chuanshu-diary__content">
                  {{ diary.content }}
                </p>
                <div v-if="diary.rewards.length" class="chuanshu-cities__tags">
                  <span v-for="(reward, index) in diary.rewards" :key="`${diary.id}-${index}`" class="chuanshu-city-tag" :class="`reward-${reward.kind}`">{{ diaryRewardText(reward) }}</span>
                </div>
              </li>
            </ul>
            <p v-else-if="!diariesError" class="chuanshu-muted">
              暂无旅行日记，宠物旅行归来后会写下日记。
            </p>
          </section>

          <section v-if="status.travel" class="chuanshu-card" data-testid="travel-history">
            <div class="chuanshu-card__head">
              <strong>旅游记录</strong>
              <span class="chuanshu-badge">{{ travelHistory.length }} 条</span>
            </div>
            <ul v-if="travelHistory.length" class="chuanshu-history__list">
              <li v-for="rec in travelHistory" :key="rec.id" class="chuanshu-history__item">
                <div class="chuanshu-history__top">
                  <span class="chuanshu-history__pet">
                    {{ rec.petName || '宠物' }}
                    <span class="chuanshu-tag">{{ rec.source === 'manual' ? '手动' : '自动' }}</span>
                    <span v-if="rec.invited" class="chuanshu-tag invite">同行邀 {{ rec.inviteCount }} 人</span>
                  </span>
                  <span class="chuanshu-muted">{{ timeFormatter.format(rec.departedAt) }}</span>
                </div>
                <div v-if="rec.foodName || rec.gearName" class="chuanshu-history__meta">
                  携带：{{ [rec.foodName, rec.gearName].filter(Boolean).join(' + ') }}
                </div>
                <div class="chuanshu-history__meta">
                  <template v-if="rec.status === 'settled'">
                    已结算<template v-if="rec.rewards.length"> · 奖励：{{ rec.rewards.map(r => `${r.name} ×${r.count}`).join('、') }}</template>
                  </template>
                  <template v-else>
                    旅行中<template v-if="rec.expectedReturnAt"> · 预计返程 {{ timeFormatter.format(rec.expectedReturnAt) }}</template>
                  </template>
                </div>
              </li>
            </ul>
            <p v-else class="chuanshu-muted">
              暂无本机旅游记录，宠物出发或返程结算后会自动记录。
            </p>
          </section>
        </main>
      </template>
    </div>
  </ActivityShell>
</template>

<style scoped>
.chuanshu-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  overflow: auto;
}

.chuanshu-card {
  padding: 14px 16px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.88);
  box-shadow: 0 2px 10px rgba(120, 80, 40, 0.08);
  color: #3b2a1a;
}

.chuanshu-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 15px;
}

.chuanshu-card p {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 1.6;
}

.chuanshu-muted {
  color: #8a7560;
  font-size: 12px !important;
}

.chuanshu-badge {
  padding: 2px 8px;
  border-radius: 999px;
  background: #f3e7d3;
  color: #7a5a32;
  font-size: 12px;
  white-space: nowrap;
}

.chuanshu-badge.on {
  background: #e3f4e6;
  color: #2f7d3f;
}

.chuanshu-badge.off {
  background: #f1f1f1;
  color: #777;
}

.chuanshu-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin: 0;
  text-align: center;
}

.chuanshu-grid div {
  padding: 8px 4px;
  border-radius: 10px;
  background: #fbf4ea;
}

.chuanshu-grid dt,
.chuanshu-list dt {
  color: #8a7560;
  font-size: 12px;
}

.chuanshu-grid dd {
  margin: 2px 0 0;
  font-size: 18px;
  font-weight: 700;
}

.chuanshu-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 6px 0 0;
}

.chuanshu-list div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}

.chuanshu-list dd {
  margin: 0;
  text-align: right;
}

.chuanshu-pets {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed #ead9c2;
}

.chuanshu-pets__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}

.chuanshu-pets__list li {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 10px;
  background: #f6f1ea;
  color: #8a7560;
  font-size: 13px;
}

.chuanshu-pets__list li.available {
  background: #eef7ef;
  color: #2f7d3f;
}

.chuanshu-pets__list li.resting {
  background: #fdf3e7;
  color: #9c621d;
}

.chuanshu-pets__head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.chuanshu-pets__ability {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  font-size: 12px;
  opacity: 0.9;
}

.chuanshu-skill {
  color: inherit;
}

.chuanshu-depart__subswitch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 10px;
  font-size: 13px;
}

.chuanshu-invite-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
  max-height: 220px;
  overflow: auto;
}

.chuanshu-invite-friend {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  background: #faf5ee;
  font-size: 13px;
  cursor: pointer;
}

.chuanshu-invite-friend.checked {
  background: #e3f4e6;
  color: #2f7d3f;
}

.chuanshu-invite-friend.invited {
  opacity: 0.6;
  cursor: default;
}

.chuanshu-invite-count {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

.chuanshu-invite-count input {
  width: 64px;
  padding: 4px 6px;
  border: 1px solid #ead9c2;
  border-radius: 8px;
  font-size: 13px;
}

.chuanshu-cities {
  margin-bottom: 10px;
}

.chuanshu-cities__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.chuanshu-city-tag {
  padding: 2px 8px;
  border-radius: 999px;
  background: #fbf4ea;
  color: #7a5a32;
  font-size: 12px;
}

.chuanshu-history__list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.chuanshu-history__item {
  padding: 8px 10px;
  border-radius: 10px;
  background: #faf5ee;
  font-size: 13px;
}

.chuanshu-history__top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.chuanshu-history__pet {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-weight: 600;
}

.chuanshu-history__meta {
  margin-top: 3px;
  font-size: 12px;
  color: #6b5742;
}

.chuanshu-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: #ead9c2;
  color: #6b4b24;
  font-size: 11px;
  font-weight: 500;
}

.chuanshu-tag.invite {
  background: #e3f4e6;
  color: #2f7d3f;
}

.chuanshu-pets__name {
  font-weight: 600;
}

.chuanshu-pets__state {
  text-align: right;
}

.chuanshu-depart {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px dashed #ead9c2;
}

.chuanshu-depart__title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
}

.chuanshu-depart__row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 8px;
}

.chuanshu-depart__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.chuanshu-depart__msg {
  margin-top: 6px !important;
}

.chuanshu-depart__msg.ok {
  color: #2f7d3f;
}

.chuanshu-depart__msg.bad {
  color: #b4452f;
}

@media (max-width: 520px) {
  .chuanshu-depart__row {
    grid-template-columns: minmax(0, 1fr);
  }
}

.chuanshu-grid--3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.chuanshu-grid dd.chuanshu-grid__small {
  font-size: 13px;
  line-height: 1.4;
}

.chuanshu-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.chuanshu-shop__list,
.chuanshu-map__list,
.chuanshu-cards__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
}

.chuanshu-shop__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 10px;
  background: #faf5ee;
  font-size: 13px;
}

.chuanshu-shop__item.locked,
.chuanshu-map__item.locked {
  opacity: 0.7;
}

.chuanshu-shop__info {
  min-width: 0;
}

.chuanshu-shop__name,
.chuanshu-map__name {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-weight: 600;
}

.chuanshu-shop__meta {
  margin-top: 2px;
  font-size: 12px;
  color: #6b5742;
}

.chuanshu-shop__buy {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.chuanshu-shop__state {
  text-align: right;
}

.chuanshu-shop__count {
  width: 52px;
  padding: 4px 6px;
  border: 1px solid #ead9c2;
  border-radius: 8px;
  font-size: 13px;
}

.chuanshu-map__item,
.chuanshu-cards__item {
  padding: 8px 10px;
  border-radius: 10px;
  background: #faf5ee;
  font-size: 13px;
}

.chuanshu-cards__list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.chuanshu-map__top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.chuanshu-tag.new {
  background: #fde2dc;
  color: #b4452f;
}

.chuanshu-tag.premium {
  background: #ece6fb;
  color: #5b45a0;
}

.chuanshu-diary__content {
  margin: 4px 0 0 !important;
  white-space: pre-wrap;
}

@media (max-width: 520px) {
  .chuanshu-cards__list {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
