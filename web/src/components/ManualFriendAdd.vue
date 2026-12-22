<script setup lang="ts">
// 好友页「手动加好友」：在当前已登录账号上直接触发，无需重新登录。默认收起。
// 支持直接导入微信群导出的 .txt；导入后可先预览：解析、去重、过滤当前账号已是好友的 GID。
// 「开始发送」把全部内容一次性交给后端，由账号工作进程在后台异步逐条发送：
// 关闭页面、刷新或切换菜单都不会中断；重新进入页面会自动恢复进度与结果。
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import api, { getApiErrorMessage } from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseTextarea from '@/components/ui/BaseTextarea.vue'
import { useAccountStore } from '@/stores/account'
import { gatewayPath } from '@/utils/gateway'

interface ItemResult {
  ok: boolean
  input: string
  inputType: string
  method: string
  gid: number
  enterOk?: boolean
  applyKeyPrefix?: string
  applySent?: boolean
  error?: string
  errorCode?: number
  errorMessage?: string
  skipped?: boolean
  skipReason?: string
  /** 被等级 / 收偷比过滤跳过时的原因说明 */
  reason?: string
  level?: number
  harvestCount?: number
  stealCount?: number
  stealRatioPercent?: number
  filterNote?: string
  dailyLimitReached?: boolean
  /** 仅失败条目：用户输入的原始行 */
  rawInput?: string
  /** Enter 成功但回包没有 apply_key 时的非敏感回包状态 */
  enterInfo?: string
}

interface InvalidItem {
  maskedInput: string
  error: string
  rawInput?: string
}

interface PendingItem {
  raw: string
  maskedInput: string
  gid: number
  inputType: string
  method: string
}

interface PreviewData {
  mode: string
  platform: string
  inputLines: number
  validLines: number
  invalidLines: number
  duplicatesRemoved: number
  existingFriendCount: number
  pendingCount: number
  friendListCount: number
  friendListChecked: boolean
  friendListPartial?: boolean
  pendingItems: PendingItem[]
  skippedExistingGids: number[]
  ignoreApplied?: boolean
  appliedBeforeCount?: number
  skippedAppliedGids?: number[]
  appliedRecordCount?: number
  invalidItems?: InvalidItem[]
  error?: string
}

interface JobStatus {
  hasJob: boolean
  jobId: string
  running: boolean
  mode: string
  platform: string
  startedAt: number
  finishedAt: number
  stopRequested: boolean
  inputLines: number
  validLines: number
  invalidLines: number
  duplicatesRemoved: number
  existingFriendCount: number
  friendListCount: number
  total: number
  processed: number
  okCount: number
  skippedCount: number
  failCount: number
  stopped: boolean
  done: boolean
  error?: string
  results: ItemResult[]
  resultsTruncated?: boolean
  skippedExistingGids?: number[]
  ignoreApplied?: boolean
  appliedBeforeCount?: number
  skippedAppliedGids?: number[]
  appliedRecordCount?: number
  invalidItems?: InvalidItem[]
  filterMinLevelEnabled?: boolean
  minLevel?: number
  filterMaxStealRatioEnabled?: boolean
  maxStealRatioPercent?: number
  filteredCount?: number
  dailyLimitReached?: boolean
  stopReason?: string
  unprocessedCount?: number
}

const props = defineProps<{ disabled?: boolean }>()

const accountStore = useAccountStore()
const { currentAccountId } = storeToRefs(accountStore)

const MAX_LINES = 5000
const POLL_INTERVAL_MS = 2000

const text = ref('')
const mode = ref<'auto' | 'share_link' | 'gid'>('auto')
const importedFileName = ref('')
const fileInput = ref<HTMLInputElement | null>(null)

// 「忽略已申请过的好友」：默认开启，可随时取消
const ignoreApplied = ref(true)
// 申请前过滤：两个开关相互独立，默认关闭（忽略等级 / 忽略收偷比）
const filterMinLevelEnabled = ref(false)
const minLevel = ref<number>(40)
const filterMaxStealRatioEnabled = ref(false)
const maxStealRatioPercent = ref<number>(50)

function filterPayload() {
  const lvl = Number(minLevel.value)
  const ratio = Number(maxStealRatioPercent.value)
  return {
    filterMinLevelEnabled: filterMinLevelEnabled.value,
    minLevel: Number.isFinite(lvl) && lvl >= 0 ? lvl : 40,
    filterMaxStealRatioEnabled: filterMaxStealRatioEnabled.value,
    maxStealRatioPercent: Number.isFinite(ratio) && ratio >= 0 ? ratio : 50,
  }
}
// 当前账号已记录的「申请过的 GID」数量
const appliedRecordCount = ref(0)
const clearing = ref(false)
const clearConfirming = ref(false)
let clearConfirmTimer: ReturnType<typeof setTimeout> | null = null

const previewing = ref(false)
const starting = ref(false)
const stopping = ref(false)
const clearingJob = ref(false)
const errorText = ref('')
const infoText = ref('')

// 预览结果与生成它时的输入快照；输入或账号变化后即失效
const preview = ref<PreviewData | null>(null)
const previewKey = ref('')

// 后端后台任务状态
const job = ref<JobStatus | null>(null)
let pollTimer: ReturnType<typeof setInterval> | null = null
let statusSeq = 0
let exportCopiedTimer: ReturnType<typeof setTimeout> | null = null
let failedCopiedTimer: ReturnType<typeof setTimeout> | null = null

const lineCount = computed(() => text.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean).length)
const jobRunning = computed(() => !!job.value?.running)
const busy = computed(() => previewing.value || starting.value || jobRunning.value)
const hasJob = computed(() => !!job.value?.hasJob)

function currentKey() {
  return [String(currentAccountId.value ?? ''), mode.value, ignoreApplied.value ? '1' : '0', text.value].join('|')
}

const previewFresh = computed(() => !!preview.value && preview.value.friendListChecked && previewKey.value === currentKey())

watch([text, mode, currentAccountId], () => {
  if (preview.value && previewKey.value !== currentKey()) {
    preview.value = null
    previewKey.value = ''
  }
})

// 切换「忽略已申请过的好友」：已检测过且有内容时立即重新检测，让待发送数量马上更新
watch(ignoreApplied, async () => {
  const hadPreview = !!preview.value
  preview.value = null
  previewKey.value = ''
  if (hadPreview && lineCount.value > 0 && currentAccountId.value && !previewing.value && !jobRunning.value)
    await runPreview()
})

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startPolling() {
  if (pollTimer)
    return
  pollTimer = setInterval(() => {
    void fetchStatus()
  }, POLL_INTERVAL_MS)
}

function applyJob(data: JobStatus | null | undefined) {
  if (!data)
    return
  job.value = data
  if (data.running)
    startPolling()
  else
    stopPolling()
}

async function fetchStatus() {
  const accountId = currentAccountId.value
  if (!accountId)
    return
  const seq = ++statusSeq
  try {
    const res = await api.get('/api/friends/manual-add/status', accountHeaders())
    if (seq !== statusSeq || String(currentAccountId.value ?? '') !== String(accountId))
      return
    const payload = res.data || {}
    if (payload.ok !== false && payload.data) {
      applyJob(payload.data)
      if (typeof payload.data.appliedRecordCount === 'number')
        appliedRecordCount.value = payload.data.appliedRecordCount
    }
  }
  catch {
    // 账号未连接或网络抖动时保留上一次状态，下次轮询再试
  }
}

watch(currentAccountId, () => {
  statusSeq++
  appliedRecordCount.value = 0
  clearConfirming.value = false
  stopPolling()
  job.value = null
  errorText.value = ''
  infoText.value = ''
  void fetchStatus()
})

onMounted(() => {
  void fetchStatus()
})

onUnmounted(() => {
  statusSeq++
  stopPolling()
  if (exportCopiedTimer)
    clearTimeout(exportCopiedTimer)
  if (failedCopiedTimer)
    clearTimeout(failedCopiedTimer)
})

function methodLabel(method: string, inputType?: string) {
  if (method === 'ReportArkClick' || (method === 'ApplyFriend' && inputType === 'share_link'))
    return '分享链接'
  if (method === 'ApplyFriend')
    return '按 GID 申请'
  return '未执行'
}

function detailText(r: ItemResult) {
  const parts: string[] = []
  if (r.skipped) {
    if (r.skipReason === 'level_below_min' || r.skipReason === 'steal_ratio_above_max')
      parts.push(`条件过滤跳过，未发送申请：${r.reason || (r.skipReason === 'level_below_min' ? '等级不足' : '收偷比超限')}`)
    else
      parts.push(r.skipReason === 'already_applied' ? '已申请过，已跳过' : '已是好友，已跳过')
  }
  if (r.filterNote)
    parts.push(r.filterNote)
  if (r.method === 'ApplyFriend' && !r.skipped) {
    if (r.enterOk === false)
      parts.push('Enter 失败')
    else if (r.enterOk)
      parts.push('Enter 成功')
    if (r.applyKeyPrefix)
      parts.push(['凭证', r.applyKeyPrefix].join(' '))
    if (r.applySent === false)
      parts.push('未发送申请')
  }
  if (!r.ok && r.error)
    parts.push(r.errorMessage || r.error)
  if (!r.ok && r.errorCode)
    parts.push(['错误码', String(r.errorCode)].join(' '))
  if (!r.ok && !r.skipped && r.enterInfo)
    parts.push(r.enterInfo)
  return parts.join('，')
}

function isFailed(r: ItemResult) {
  return !r.ok && !r.skipped
}

/** 失败条目的原始输入行：失败结果 + 无效行，按出现顺序去重 */
const failedRawInputs = computed(() => {
  const j = job.value
  if (!j || !j.hasJob)
    return [] as string[]
  const out: string[] = []
  const seen = new Set<string>()
  const push = (v?: string) => {
    const line = typeof v === 'string' ? v.trim() : ''
    if (line && !seen.has(line)) {
      seen.add(line)
      out.push(line)
    }
  }
  for (const r of j.results || []) {
    if (isFailed(r))
      push(r.rawInput)
  }
  for (const it of j.invalidItems || [])
    push(it.rawInput)
  return out
})

const showFailedActions = computed(() => {
  const j = job.value
  if (!j || !j.hasJob || failedRawInputs.value.length === 0)
    return false
  return (j.failCount || 0) > 0 || (j.invalidLines || 0) > 0
})

const failedCopied = ref(false)

async function copyTextToClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  }
  catch {
    // 非安全上下文（如 http 访问）没有 clipboard API，退回到隐藏文本框复制
    const ta = document.createElement('textarea')
    ta.value = value
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    }
    catch {
      ok = false
    }
    document.body.removeChild(ta)
    return ok
  }
}

async function copyFailedRawInputs() {
  const lines = failedRawInputs.value
  if (lines.length === 0)
    return
  const ok = await copyTextToClipboard(lines.join('\n'))
  failedCopied.value = ok
  if (!ok)
    errorText.value = '复制失败，请手动选中原始信息复制'
  if (failedCopiedTimer)
    clearTimeout(failedCopiedTimer)
  if (ok) {
    failedCopiedTimer = setTimeout(() => {
      failedCopied.value = false
      failedCopiedTimer = null
    }, 2000)
  }
}

/** 把失败条目的原始行填回输入框，便于核对或重试；不清空后台任务结果。 */
function fillFailedRawInputs() {
  const lines = failedRawInputs.value
  if (lines.length === 0)
    return
  text.value = lines.join('\n')
  importedFileName.value = ''
  infoText.value = `已把 ${lines.length} 条失败的原始信息填回输入框，可核对后重新检测或发送`
}

function isFiltered(r: ItemResult) {
  return !!r.skipped && (r.skipReason === 'level_below_min' || r.skipReason === 'steal_ratio_above_max')
}

function resultState(r: ItemResult) {
  if (isFiltered(r))
    return '过滤跳过'
  if (r.skipped)
    return '跳过'
  return r.ok ? '成功' : '失败'
}

function formatTime(ts: number) {
  if (!ts)
    return ''
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return [pad(d.getHours()), pad(d.getMinutes()), pad(d.getSeconds())].join(':')
}

const jobStateText = computed(() => {
  const j = job.value
  if (!j || !j.hasJob)
    return ''
  if (j.running)
    return j.stopRequested ? '正在停止…' : '后台发送中…'
  if (j.error)
    return '异常结束'
  if (j.dailyLimitReached)
    return '已自动停止（今日申请已达上限）'
  if (j.stopped)
    return '已停止'
  if (j.done)
    return j.total === 0 ? '已完成（没有需要发送的条目）' : '已完成'
  return ''
})

const headerBadge = computed(() => {
  const j = job.value
  if (!j || !j.hasJob)
    return ''
  if (j.running)
    return ['后台发送中', j.processed + '/' + j.total].join(' ')
  return ''
})

function accountHeaders() {
  return { headers: { 'x-account-id': String(currentAccountId.value) }, skipErrorToast: true } as any
}

function openFilePicker() {
  fileInput.value?.click()
}

async function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files && input.files[0]
  input.value = ''
  if (!file)
    return
  errorText.value = ''
  infoText.value = ''
  try {
    const content = await file.text()
    text.value = content.replace(/^\uFEFF/, '')
    importedFileName.value = file.name
    if (lineCount.value === 0) {
      errorText.value = '文件里没有可导入的内容'
      return
    }
    if (lineCount.value > MAX_LINES) {
      errorText.value = ['一次最多导入', MAX_LINES, '行（当前', lineCount.value, '行）'].join(' ')
      return
    }
    infoText.value = ['已导入', file.name, '（', lineCount.value, ' 行）'].join(' ')
    await runPreview()
  }
  catch {
    errorText.value = '读取文件失败'
  }
}

function checkInput(): boolean {
  if (!currentAccountId.value) {
    errorText.value = '请先选择账号'
    return false
  }
  if (lineCount.value === 0) {
    errorText.value = '请粘贴或导入至少一行 GID 或分享链接'
    return false
  }
  if (lineCount.value > MAX_LINES) {
    errorText.value = ['一次最多导入', MAX_LINES, '行（当前', lineCount.value, '行）'].join(' ')
    return false
  }
  return true
}

/** 调预览接口：解析、去重、过滤已是好友。 */
async function runPreview(): Promise<boolean> {
  errorText.value = ''
  if (!checkInput())
    return false
  const key = currentKey()
  previewing.value = true
  try {
    const res = await api.post('/api/friends/manual-add/preview', { text: text.value, mode: mode.value, ignoreApplied: ignoreApplied.value }, {
      ...accountHeaders(),
      timeout: 70000,
    })
    const payload = res.data || {}
    const data: PreviewData | undefined = payload.data
    if (data && typeof data.appliedRecordCount === 'number')
      appliedRecordCount.value = data.appliedRecordCount
    if (payload.ok === false || !data || !data.friendListChecked) {
      preview.value = data || null
      previewKey.value = ''
      errorText.value = getApiErrorMessage(payload, '检测已有好友失败')
      return false
    }
    preview.value = data
    previewKey.value = key
    return true
  }
  catch (error: any) {
    const data = error?.response?.data?.data
    if (data && typeof data.appliedRecordCount === 'number')
      appliedRecordCount.value = data.appliedRecordCount
    preview.value = data || null
    previewKey.value = ''
    errorText.value = getApiErrorMessage(error, '检测已有好友失败')
    return false
  }
  finally {
    previewing.value = false
  }
}

/** 开始发送：全部内容一次性提交给后端，后端过滤已有好友后在后台异步发送。 */
async function startSend() {
  errorText.value = ''
  infoText.value = ''
  if (!checkInput())
    return
  if (jobRunning.value) {
    errorText.value = '当前已有加好友后台任务正在执行，请等待完成或先停止'
    return
  }
  starting.value = true
  statusSeq++
  try {
    const res = await api.post('/api/friends/manual-add/start', { text: text.value, mode: mode.value, ignoreApplied: ignoreApplied.value, ...filterPayload() }, {
      ...accountHeaders(),
      timeout: 70000,
    })
    const payload = res.data || {}
    if (payload.ok === false || !payload.data) {
      errorText.value = getApiErrorMessage(payload, '启动后台加好友任务失败')
      return
    }
    applyJob(payload.data)
    if (payload.data.running)
      infoText.value = '已提交后台发送，关闭页面或切换菜单不会中断'
    else if (payload.data.done && payload.data.total === 0)
      infoText.value = '没有需要发送的条目（已是好友或无效的都已过滤）'
    // 发送后好友关系可能变化，下次预览重新检测
    previewKey.value = ''
  }
  catch (error: any) {
    const resp = error?.response
    if (resp?.status === 409 && resp?.data?.data)
      applyJob(resp.data.data)
    errorText.value = getApiErrorMessage(error, '启动后台加好友任务失败')
    if (resp?.status !== 409)
      void fetchStatus()
  }
  finally {
    starting.value = false
  }
}

/** 清空当前账号的「已申请过」记录：第一次点击进入确认状态，再点一次「确认清空」才执行。 */
async function clearAppliedHistory() {
  if (!currentAccountId.value)
    return
  if (!clearConfirming.value) {
    clearConfirming.value = true
    if (clearConfirmTimer)
      clearTimeout(clearConfirmTimer)
    clearConfirmTimer = setTimeout(() => {
      clearConfirming.value = false
    }, 5000)
    return
  }
  clearConfirming.value = false
  if (clearConfirmTimer)
    clearTimeout(clearConfirmTimer)
  clearing.value = true
  errorText.value = ''
  try {
    const res = await api.post('/api/friends/manual-add/clear-applied', {}, accountHeaders())
    const payload = res.data || {}
    if (payload.ok === false) {
      errorText.value = getApiErrorMessage(payload, '清空记录失败')
      return
    }
    appliedRecordCount.value = Number(payload.data?.appliedRecordCount) || 0
    infoText.value = ['已清空申请过的 GID 记录（', Number(payload.data?.clearedCount) || 0, ' 个）'].join('')
    if (preview.value && lineCount.value > 0 && !jobRunning.value) {
      preview.value = null
      previewKey.value = ''
      await runPreview()
    }
  }
  catch (error: any) {
    errorText.value = getApiErrorMessage(error, '清空记录失败')
  }
  finally {
    clearing.value = false
  }
}

/** 清空本次运行的任务日志/结果：仅任务已结束时可用；后端清空后刷新页面也不会恢复。 */
async function clearJobLog() {
  if (!currentAccountId.value || !hasJob.value || jobRunning.value || clearingJob.value)
    return
  clearingJob.value = true
  statusSeq++
  stopPolling()
  errorText.value = ''
  try {
    const res = await api.post('/api/friends/manual-add/clear-job', {}, accountHeaders())
    const payload = res.data || {}
    if (payload.ok === false) {
      errorText.value = getApiErrorMessage(payload, '清空日志失败')
      return
    }
    statusSeq++
    job.value = null
    failedCopied.value = false
    if (failedCopiedTimer) {
      clearTimeout(failedCopiedTimer)
      failedCopiedTimer = null
    }
    if (typeof payload.data?.appliedRecordCount === 'number')
      appliedRecordCount.value = payload.data.appliedRecordCount
    infoText.value = '已清空本次运行的任务日志与结果'
  }
  catch (error: any) {
    errorText.value = getApiErrorMessage(error, '清空日志失败')
    if (error?.response?.status === 409)
      void fetchStatus()
  }
  finally {
    clearingJob.value = false
  }
}

async function stopSending() {
  if (!currentAccountId.value)
    return
  stopping.value = true
  try {
    const res = await api.post('/api/friends/manual-add/stop', {}, accountHeaders())
    const payload = res.data || {}
    if (payload.data)
      applyJob(payload.data)
  }
  catch (error: any) {
    errorText.value = getApiErrorMessage(error, '停止失败')
  }
  finally {
    stopping.value = false
    void fetchStatus()
  }
}

// 「获取微信群分享链接」说明：下载地址用构建时的网关前缀（飞牛包为 /app/qq-farm-bot/），本地开发为 /
const exportScriptUrl = gatewayPath('/downloads/export-qqfarm-groups.sh')
const exportBundleUrl = gatewayPath('/downloads/qqfarm-export-macos-arm64.tar.gz')

const EXTRACT_CMD = 'tar -xzf ~/Downloads/qqfarm-export-macos-arm64.tar.gz -C ~ && chmod +x ~/qqfarm-export/qqfarm-export ~/qqfarm-export/export-qqfarm-groups.sh'
const RUN_GROUPS_CMD = '~/qqfarm-export/export-qqfarm-groups.sh'
const RUN_ARGS_CMD = '~/qqfarm-export/export-qqfarm-groups.sh "群名1" "群名2"'
const RUN_OUT_CMD = 'OUT_FILE=~/Downloads/my-farm.txt ~/qqfarm-export/export-qqfarm-groups.sh'
const RUN_NOCACHE_CMD = '~/qqfarm-export/export-qqfarm-groups.sh -no-cache'
const RUN_ALL_DAYS_CMD = '~/qqfarm-export/export-qqfarm-groups.sh -days 0'

const copiedCmd = ref('')

async function copyCommand(cmd: string) {
  let ok = false
  try {
    await navigator.clipboard.writeText(cmd)
    ok = true
  }
  catch {
    // 非安全上下文（如 http 访问）没有 clipboard API，退回到隐藏文本框复制
    const ta = document.createElement('textarea')
    ta.value = cmd
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      ok = document.execCommand('copy')
    }
    catch {
      ok = false
    }
    document.body.removeChild(ta)
  }
  copiedCmd.value = ok ? cmd : ''
  if (exportCopiedTimer)
    clearTimeout(exportCopiedTimer)
  if (ok) {
    exportCopiedTimer = setTimeout(() => {
      copiedCmd.value = ''
      exportCopiedTimer = null
    }, 2000)
  }
}
</script>

<template>
  <details class="manual-friend-add">
    <summary>
      手动加好友（导入 .txt / 分享链接 / GID）
      <span v-if="headerBadge" class="manual-friend-add__badge">{{ headerBadge }}</span>
    </summary>
    <p class="manual-friend-add__hint">
      在当前已登录账号上直接发送好友申请，不需要重新登录。可直接导入微信群导出的 .txt，或每行粘贴一条：微信分享参数
      <code>?uid=…&amp;openid=…</code> 或纯数字 GID。开始发送时后端会自动去重，并过滤当前账号已是好友的 GID，然后逐条发送，多条之间间隔 2 秒。
      分享链接会携带 <code>share_key</code> 以分享方式进入对方农场，取得加好友凭证后发送好友申请，微信和 QQ 账号都可用。
    </p>
    <p class="manual-friend-add__hint manual-friend-add__bg-hint">
      任务在后台异步执行，关闭页面或切换菜单不会中断，随时回来可查看进度或停止。
    </p>
    <div class="manual-friend-add__input-row">
      <BaseTextarea
        v-model="text"
        :rows="4"
        placeholder="?uid=1234567890&amp;openid=xxxx&amp;share_source=1&amp;doc_id=10&#10;1234567890"
        :disabled="previewing || starting || props.disabled"
        class="manual-friend-add__input"
      />
      <div class="manual-friend-add__import">
        <input
          ref="fileInput"
          type="file"
          accept=".txt,.log,.csv,text/plain"
          class="manual-friend-add__file"
          :disabled="previewing || starting || props.disabled"
          @change="onFileChange"
        >
        <BaseButton
          variant="secondary"
          size="sm"
          :disabled="previewing || starting || props.disabled"
          @click="openFilePicker"
        >
          导入 .txt 文件
        </BaseButton>
        <span v-if="importedFileName" class="manual-friend-add__filename" :title="importedFileName">{{ importedFileName }}</span>
      </div>
    </div>
    <details class="manual-friend-add__export-guide">
      <summary>获取微信群分享链接（macOS 导出脚本与运行方法）</summary>
      <p class="manual-friend-add__hint">
        在 Mac 上运行导出工具，从指定的微信群聊天记录里提取「QQ经典农场」小程序分享链接，默认只提取最近 3 天内的群消息，跨群按 uid 去重后保存为 .txt，再回到这里导入即可批量发送好友申请。
      </p>
      <div class="manual-friend-add__row manual-friend-add__downloads">
        <a
          class="manual-friend-add__download"
          :href="exportBundleUrl"
          download="qqfarm-export-macos-arm64.tar.gz"
        >下载完整工具包 qqfarm-export-macos-arm64.tar.gz（约 3.3 MB）</a>
        <a
          class="manual-friend-add__download"
          :href="exportScriptUrl"
          download="export-qqfarm-groups.sh"
        >下载导出脚本 export-qqfarm-groups.sh</a>
      </div>
      <p class="manual-friend-add__hint manual-friend-add__detail">
        完整工具包已包含 macOS Apple Silicon（arm64）主程序、导出脚本和 groups.txt 群名模板，解压后约 7.6 MB，推荐直接下载；单独的脚本需要和主程序放在同一目录才能使用。
      </p>
      <ol class="manual-friend-add__steps">
        <li>
          <strong>解压并赋权</strong>：在「终端」执行
          <div class="manual-friend-add__cmd">
            <code>{{ EXTRACT_CMD }}</code>
            <button type="button" class="manual-friend-add__copy" @click="copyCommand(EXTRACT_CMD)">
              {{ copiedCmd === EXTRACT_CMD ? '已复制' : '复制' }}
            </button>
          </div>
        </li>
        <li>
          <strong>前置条件</strong>：Mac 已登录微信，且终端已开启「完全磁盘访问权限」（系统设置 → 隐私与安全性 → 完全磁盘访问权限）。
        </li>
        <li>
          <strong>运行导出</strong>：
          <ul class="manual-friend-add__substeps">
            <li>
              方式 A（推荐，多群配置）：用文本编辑器编辑 <code>~/qqfarm-export/groups.txt</code>（一行一个微信群名或群备注），然后运行
              <div class="manual-friend-add__cmd">
                <code>{{ RUN_GROUPS_CMD }}</code>
                <button type="button" class="manual-friend-add__copy" @click="copyCommand(RUN_GROUPS_CMD)">
                  {{ copiedCmd === RUN_GROUPS_CMD ? '已复制' : '复制' }}
                </button>
              </div>
            </li>
            <li>
              方式 B（命令行传参，覆盖 groups.txt）：
              <div class="manual-friend-add__cmd">
                <code>{{ RUN_ARGS_CMD }}</code>
                <button type="button" class="manual-friend-add__copy" @click="copyCommand(RUN_ARGS_CMD)">
                  {{ copiedCmd === RUN_ARGS_CMD ? '已复制' : '复制' }}
                </button>
              </div>
            </li>
          </ul>
          直接运行 <code>./export-qqfarm-groups.sh</code> 即可，不用每次手动输入 <code>sudo</code>。首次运行或微信密钥变化时，脚本会自动提权 <code>sudo</code>（需要输入 Mac 登录密码）扫描一次微信内存，并将密钥缓存到 <code>~/.qqfarm-export/keys-cache.json</code>（仅保存在本机，权限 <code>0600</code>）；之后再次运行会优先使用缓存的密钥直接解密导出，命中缓存时无需输入密码。导出默认只提取最近 3 天内的群消息（分享链接超过 3 天即过期），同一个 <code>uid</code> 只保留最近发送的那条消息对应的链接，历史旧链接会被去掉；导出结果跨群按 <code>uid</code> 去重，默认输出到 <code>~/Downloads/qqfarm-share.txt</code>。如需强制重新扫描内存，可加 <code>-no-cache</code>：
          <div class="manual-friend-add__cmd">
            <code>{{ RUN_NOCACHE_CMD }}</code>
            <button type="button" class="manual-friend-add__copy" @click="copyCommand(RUN_NOCACHE_CMD)">
              {{ copiedCmd === RUN_NOCACHE_CMD ? '已复制' : '复制' }}
            </button>
          </div>
          如需提取全部历史消息，可加 <code>-days 0</code>（或 <code>DAYS=0 ./export-qqfarm-groups.sh</code>）；也可以用 <code>-days N</code> 或 <code>DAYS=N</code> 指定其他天数：
          <div class="manual-friend-add__cmd">
            <code>{{ RUN_ALL_DAYS_CMD }}</code>
            <button type="button" class="manual-friend-add__copy" @click="copyCommand(RUN_ALL_DAYS_CMD)">
              {{ copiedCmd === RUN_ALL_DAYS_CMD ? '已复制' : '复制' }}
            </button>
          </div>
          如需自定义输出路径：
          <div class="manual-friend-add__cmd">
            <code>{{ RUN_OUT_CMD }}</code>
            <button type="button" class="manual-friend-add__copy" @click="copyCommand(RUN_OUT_CMD)">
              {{ copiedCmd === RUN_OUT_CMD ? '已复制' : '复制' }}
            </button>
          </div>
        </li>
        <li>
          <strong>导入发送</strong>：点击上方「导入 .txt 文件」，选择 <code>qqfarm-share.txt</code>，即可自动过滤已有好友和已申请过的记录并在后台发送。
        </li>
      </ol>
      <p class="manual-friend-add__hint manual-friend-add__detail">
        仅支持 macOS Apple Silicon（arm64）；不修改微信、不安装插件，临时解密文件用完会自动删除。
      </p>
    </details>
    <div class="manual-friend-add__row">
      <label class="manual-friend-add__mode">
        方式
        <select v-model="mode" :disabled="busy || props.disabled">
          <option value="auto">自动识别</option>
          <option value="share_link">分享链接 (share_key + ApplyFriend)</option>
          <option value="gid">按 GID 申请 (ApplyFriend)</option>
        </select>
      </label>
      <label class="manual-friend-add__toggle" title="开启后，之前已成功发出过申请（对方可能还没同意）的 GID 会被跳过，不再重复申请">
        <input
          v-model="ignoreApplied"
          type="checkbox"
          role="switch"
          :disabled="busy || props.disabled"
        >
        忽略已申请过的好友
      </label>
      <BaseButton
        variant="secondary"
        size="sm"
        :loading="previewing"
        :disabled="busy || props.disabled || !currentAccountId || lineCount === 0"
        @click="runPreview"
      >
        检测并过滤已有好友{{ lineCount > 0 ? '（' + lineCount + ' 行）' : '' }}
      </BaseButton>
      <BaseButton
        variant="primary"
        size="sm"
        :loading="starting"
        :disabled="busy || props.disabled || !currentAccountId || lineCount === 0 || (previewFresh && preview!.pendingCount === 0)"
        @click="startSend"
      >
        开始发送{{ previewFresh ? '（' + preview!.pendingCount + ' 条）' : '' }}
      </BaseButton>
      <BaseButton
        v-if="jobRunning"
        variant="danger"
        size="sm"
        :disabled="stopping || !!job?.stopRequested"
        @click="stopSending"
      >
        {{ job?.stopRequested ? '正在停止…' : '停止' }}
      </BaseButton>
    </div>
    <div class="manual-friend-add__row manual-friend-add__filters">
      <label class="manual-friend-add__toggle" title="开启后，对方等级低于所填等级时不发送好友申请；关闭即忽略等级">
        <input
          v-model="filterMinLevelEnabled"
          type="checkbox"
          role="switch"
          :disabled="busy || props.disabled"
        >
        限制最低等级
      </label>
      <label class="manual-friend-add__number">
        <input
          v-model.number="minLevel"
          type="number"
          min="1"
          step="1"
          :disabled="!filterMinLevelEnabled || busy || props.disabled"
        >
        级以下不加
      </label>
      <label class="manual-friend-add__toggle" title="开启后，对方收偷比高于所填百分比时不发送好友申请；关闭即忽略收偷比">
        <input
          v-model="filterMaxStealRatioEnabled"
          type="checkbox"
          role="switch"
          :disabled="busy || props.disabled"
        >
        限制最大收偷比
      </label>
      <label class="manual-friend-add__number">
        <input
          v-model.number="maxStealRatioPercent"
          type="number"
          min="0"
          step="1"
          :disabled="!filterMaxStealRatioEnabled || busy || props.disabled"
        >
        % 以上不加
      </label>
      <span class="manual-friend-add__detail">收偷比 = 偷菜 ÷ 收获 × 100%（按生涯收获 / 生涯偷菜计算）；拉不到生涯数据时忽略收偷比限制并继续申请；被过滤跳过的不会记入已申请记录</span>
    </div>
    <div class="manual-friend-add__row manual-friend-add__history">
      <span class="manual-friend-add__detail">已记录 {{ appliedRecordCount }} 个申请过的 GID</span>
      <BaseButton
        :variant="clearConfirming ? 'danger' : 'secondary'"
        size="sm"
        :loading="clearing"
        :disabled="appliedRecordCount === 0 || clearing || starting || props.disabled || !currentAccountId || jobRunning"
        @click="clearAppliedHistory"
      >
        {{ clearConfirming ? '确认清空之前的申请记录？' : '清空之前的申请记录' }}
      </BaseButton>
      <span v-if="clearConfirming" class="manual-friend-add__detail">再点一次「确认清空之前的申请记录？」，清空后这些 GID 下次可以再次申请</span>
    </div>
    <p v-if="infoText" class="manual-friend-add__result">
      {{ infoText }}
    </p>
    <p v-if="errorText" class="manual-friend-add__result is-error">
      {{ errorText }}
    </p>
    <div v-if="preview" class="manual-friend-add__summary">
      <p class="manual-friend-add__bar" :class="{ 'is-stale': !previewFresh && preview.friendListChecked }">
        检测结果：共 {{ preview.inputLines }} 行 · 去重 {{ preview.duplicatesRemoved }} 条 · 已是好友 {{ preview.existingFriendCount }} 条 · 已申请过 {{ preview.appliedBeforeCount || 0 }} 条<template v-if="preview.ignoreApplied === false">
          （未忽略）
        </template> · 待发送 {{ preview.pendingCount }} 条<template v-if="preview.invalidLines">
          · 无效 {{ preview.invalidLines }} 条
        </template>
        <template v-if="preview.friendListChecked">
          （当前好友 {{ preview.friendListCount }} 位）
        </template>
        <template v-if="!previewFresh && preview.friendListChecked">
          · 内容已变更，开始发送时会按新内容重新检测
        </template>
      </p>
      <p v-if="!preview.friendListChecked" class="manual-friend-add__result is-error">
        未能核对当前账号好友列表<template v-if="preview.error">：{{ preview.error }}</template>，为避免重复申请不会发送。
      </p>
      <details v-if="preview.friendListChecked && preview.pendingItems.length" class="manual-friend-add__pending">
        <summary>查看待发送列表（{{ preview.pendingItems.length }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="(it, idx) in preview.pendingItems" :key="idx">
            <span class="manual-friend-add__gid">{{ it.gid }}</span>
            <span class="manual-friend-add__method">{{ methodLabel(it.method, it.inputType) }}</span>
            <span class="manual-friend-add__detail">{{ it.maskedInput }}</span>
          </li>
        </ul>
      </details>
      <details v-if="preview.skippedAppliedGids && preview.skippedAppliedGids.length" class="manual-friend-add__pending">
        <summary>查看已申请过而跳过的 GID（{{ preview.skippedAppliedGids.length }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="gid in preview.skippedAppliedGids" :key="gid" class="is-skip">
            <span class="manual-friend-add__gid">{{ gid }}</span>
            <span class="manual-friend-add__detail">之前已申请过，已跳过</span>
          </li>
        </ul>
      </details>
      <details v-if="preview.invalidItems && preview.invalidItems.length" class="manual-friend-add__pending">
        <summary>查看无效行（{{ preview.invalidLines }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="(it, idx) in preview.invalidItems" :key="idx" class="is-error">
            <span class="manual-friend-add__gid">{{ it.maskedInput }}</span>
            <span class="manual-friend-add__detail">{{ it.error }}</span>
            <code v-if="it.rawInput" class="manual-friend-add__raw" title="原始输入">{{ it.rawInput }}</code>
          </li>
        </ul>
      </details>
    </div>
    <div v-if="hasJob && job" class="manual-friend-add__summary">
      <div class="manual-friend-add__job-toolbar">
        <BaseButton
          variant="secondary"
          size="sm"
          :loading="clearingJob"
          :disabled="!hasJob || jobRunning || clearingJob || props.disabled || !currentAccountId"
          @click="clearJobLog"
        >
          清空日志
        </BaseButton>
        <span class="manual-friend-add__detail">{{ jobRunning ? '任务运行中，结束后可清空日志' : '清空本次运行的任务日志与结果' }}</span>
      </div>
      <p class="manual-friend-add__bar">
        后台任务：共 {{ job.inputLines }} 行 · 去重 {{ job.duplicatesRemoved }} 条 · 已是好友 {{ job.existingFriendCount }} 条 · 已申请过 {{ job.appliedBeforeCount || 0 }} 条<template v-if="job.ignoreApplied === false">
          （未忽略）
        </template><template v-if="job.invalidLines">
          · 无效 {{ job.invalidLines }} 条
        </template> · 待发送 {{ job.total }} 条
      </p>
      <p class="manual-friend-add__result">
        已处理 {{ job.processed }} / {{ job.total }}，成功 {{ job.okCount }}，失败 {{ job.failCount }}<template v-if="job.filteredCount">
          ，条件过滤跳过 {{ job.filteredCount }}
        </template>，{{ jobStateText }}
        <span v-if="job.startedAt" class="manual-friend-add__detail">
          （开始 {{ formatTime(job.startedAt) }}<template v-if="job.finishedAt">，结束 {{ formatTime(job.finishedAt) }}</template>）
        </span>
      </p>
      <p v-if="job.error" class="manual-friend-add__result is-error">
        {{ job.error }}
      </p>
      <p v-if="job.dailyLimitReached" class="manual-friend-add__result is-error">
        {{ job.stopReason || '今日发出的好友申请已达上限（错误码 1005027），已自动停止剩余任务' }}<template v-if="job.unprocessedCount">
          ；剩余 {{ job.unprocessedCount }} 条未处理，未记入已申请记录，明天可直接重新发送
        </template><template v-else>
          ；触发上限的这条未记入已申请记录，明天可直接重新发送
        </template>
      </p>
      <p v-if="job.filterMinLevelEnabled || job.filterMaxStealRatioEnabled" class="manual-friend-add__result manual-friend-add__detail">
        申请前过滤：<template v-if="job.filterMinLevelEnabled">
          最低等级 {{ job.minLevel }} 级
        </template><template v-if="job.filterMinLevelEnabled && job.filterMaxStealRatioEnabled">
          ·
        </template><template v-if="job.filterMaxStealRatioEnabled">
          最大收偷比 {{ job.maxStealRatioPercent }}%
        </template>
      </p>
      <p v-if="job.resultsTruncated" class="manual-friend-add__result manual-friend-add__detail">
        结果较多，仅显示最近的部分条目。
      </p>
      <ul v-if="job.results.length" class="manual-friend-add__list">
        <li v-for="(r, idx) in job.results" :key="idx" :class="r.skipped ? 'is-skip' : (r.ok ? 'is-ok' : 'is-error')">
          <span class="manual-friend-add__gid">{{ r.gid || r.input }}</span>
          <span class="manual-friend-add__method">{{ methodLabel(r.method, r.inputType) }}</span>
          <span>{{ resultState(r) }}</span>
          <span v-if="detailText(r)" class="manual-friend-add__detail">{{ detailText(r) }}</span>
          <code v-if="isFailed(r) && r.rawInput" class="manual-friend-add__raw" title="原始输入">{{ r.rawInput }}</code>
        </li>
      </ul>
      <div v-if="showFailedActions" class="manual-friend-add__failed-actions">
        <button type="button" class="manual-friend-add__copy" @click="copyFailedRawInputs">
          {{ failedCopied ? '已复制' : '复制失败原始信息' }}
        </button>
        <button type="button" class="manual-friend-add__copy" :disabled="jobRunning" @click="fillFailedRawInputs">
          失败项填回输入框
        </button>
        <span class="manual-friend-add__detail">共 {{ failedRawInputs.length }} 条失败原始信息</span>
      </div>
      <details v-if="job.skippedExistingGids && job.skippedExistingGids.length" class="manual-friend-add__pending">
        <summary>查看已是好友而跳过的 GID（{{ job.skippedExistingGids.length }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="gid in job.skippedExistingGids" :key="gid" class="is-skip">
            <span class="manual-friend-add__gid">{{ gid }}</span>
            <span class="manual-friend-add__detail">已是好友，已跳过</span>
          </li>
        </ul>
      </details>
      <details v-if="job.skippedAppliedGids && job.skippedAppliedGids.length" class="manual-friend-add__pending">
        <summary>查看已申请过而跳过的 GID（{{ job.skippedAppliedGids.length }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="gid in job.skippedAppliedGids" :key="gid" class="is-skip">
            <span class="manual-friend-add__gid">{{ gid }}</span>
            <span class="manual-friend-add__detail">之前已申请过，已跳过</span>
          </li>
        </ul>
      </details>
      <details v-if="job.invalidItems && job.invalidItems.length" class="manual-friend-add__pending">
        <summary>查看无效行（{{ job.invalidLines }}）</summary>
        <ul class="manual-friend-add__list">
          <li v-for="(it, idx) in job.invalidItems" :key="idx" class="is-error">
            <span class="manual-friend-add__gid">{{ it.maskedInput }}</span>
            <span class="manual-friend-add__detail">{{ it.error }}</span>
            <code v-if="it.rawInput" class="manual-friend-add__raw" title="原始输入">{{ it.rawInput }}</code>
          </li>
        </ul>
      </details>
    </div>
  </details>
</template>

<style scoped>
.manual-friend-add__number {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}

.manual-friend-add__number input {
  width: 64px;
  padding: 2px 6px;
  font-size: 12px;
}

.manual-friend-add__job-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.manual-friend-add__raw {
  flex: 1 1 100%;
  display: block;
  min-width: 0;
  margin-top: 2px;
  padding: 3px 8px;
  border: 1px solid #fecaca;
  border-radius: 6px;
  background: #fef2f2;
  color: #7f1d1d;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  overflow-wrap: anywhere;
  user-select: all;
  cursor: text;
}

:global(.dark) .manual-friend-add__raw {
  border-color: #7f1d1d;
  background: #2a1215;
  color: #fecaca;
}

.manual-friend-add__failed-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  font-size: 12px;
}

.manual-friend-add__failed-actions .manual-friend-add__copy:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.manual-friend-add {
  border: 1px dashed var(--ui-border, #d1d5db);
  border-radius: 12px;
  background: var(--ui-card, #fff);
  padding: 8px 12px;
  font-size: 13px;
}

:global(.dark) .manual-friend-add {
  background: #1f2937;
  border-color: #374151;
}

.manual-friend-add summary {
  cursor: pointer;
  color: var(--ui-text-secondary, #6b7280);
  user-select: none;
}

.manual-friend-add__badge {
  display: inline-block;
  margin-left: 8px;
  padding: 1px 8px;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 12px;
}

:global(.dark) .manual-friend-add__badge {
  background: #1e3a8a;
  color: #bfdbfe;
}

.manual-friend-add__hint {
  margin: 8px 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--ui-text-secondary, #6b7280);
}

.manual-friend-add__bg-hint {
  margin-top: -4px;
}

.manual-friend-add__input-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 8px;
}

.manual-friend-add__input {
  flex: 1 1 320px;
  min-width: 0;
}

.manual-friend-add__import {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  max-width: 200px;
}

.manual-friend-add__file {
  display: none;
}

.manual-friend-add__filename {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--ui-text-secondary, #6b7280);
}

.manual-friend-add__toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
  user-select: none;
}

.manual-friend-add__toggle input {
  cursor: pointer;
}

.manual-friend-add__history {
  font-size: 12px;
}

.manual-friend-add__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.manual-friend-add__mode {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text-secondary, #6b7280);
}

.manual-friend-add__mode select {
  border: 1px solid var(--ui-border, #d1d5db);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  padding: 4px 8px;
  font-size: 12px;
}

.manual-friend-add__result {
  margin: 8px 0 0;
  font-size: 12px;
}

.manual-friend-add__bar {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--ui-bg-muted, #f3f4f6);
  font-size: 12px;
  line-height: 1.6;
}

:global(.dark) .manual-friend-add__bar {
  background: #111827;
}

.manual-friend-add__bar.is-stale {
  opacity: 0.7;
}

.manual-friend-add__pending {
  margin-top: 4px;
}

.manual-friend-add__pending summary {
  font-size: 12px;
}

.manual-friend-add__list {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
  line-height: 1.6;
  max-height: 320px;
  overflow: auto;
}

.manual-friend-add__list li {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  word-break: break-all;
}

.manual-friend-add__method,
.manual-friend-add__detail {
  color: var(--ui-text-secondary, #6b7280);
}

.is-ok {
  color: #15803d;
}

.is-error {
  color: #b91c1c;
}

.is-skip {
  color: #92400e;
}

:global(.dark) .is-ok {
  color: #4ade80;
}

:global(.dark) .is-error {
  color: #f87171;
}

:global(.dark) .is-skip {
  color: #fbbf24;
}

.manual-friend-add__export-guide {
  margin: 8px 0;
  padding: 6px 10px;
  border: 1px solid var(--ui-border, #e5e7eb);
  border-radius: 8px;
}

.manual-friend-add__export-guide > summary {
  font-size: 12px;
}

.manual-friend-add__downloads {
  margin-top: 4px;
}

.manual-friend-add__download {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border: 1px solid var(--ui-border, #d1d5db);
  border-radius: 8px;
  font-size: 12px;
  color: #1d4ed8;
  text-decoration: none;
}

.manual-friend-add__download:hover {
  text-decoration: underline;
}

:global(.dark) .manual-friend-add__download {
  color: #93c5fd;
  border-color: #374151;
}

.manual-friend-add__steps {
  margin: 6px 0;
  padding-left: 20px;
  font-size: 12px;
  line-height: 1.7;
}

.manual-friend-add__steps > li {
  margin-top: 4px;
}

.manual-friend-add__substeps {
  margin: 2px 0 4px;
  padding-left: 18px;
}

.manual-friend-add__cmd {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 4px 0;
}

.manual-friend-add__cmd code {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--ui-bg-muted, #f3f4f6);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: all;
}

:global(.dark) .manual-friend-add__cmd code {
  background: #111827;
}

.manual-friend-add__copy {
  flex: none;
  padding: 3px 8px;
  border: 1px solid var(--ui-border, #d1d5db);
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}
</style>
