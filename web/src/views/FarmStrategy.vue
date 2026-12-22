<script setup lang="ts">
import { NTab } from 'naive-ui/es/tabs'
import { computed, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PageTabs from '@/components/PageTabs.vue'
import RanchStrategy from '@/views/RanchStrategy.vue'
import Settings from '@/views/Settings.vue'

// 统一「策略」页：农场（种植策略 + 自动控制 + 大小号 + 活动设置，合成一块单栏逐行排列）、牧场。
// 从牧场侧栏「策略」（/ranch/strategy）进入默认选「牧场」，其余默认「农场」；?tab=farm|ranch 可直接指定。
// 旧链接 ?tab=automation|fnos-coop|fnos-alt 已并入「农场」，打开时归到农场。
const route = useRoute()
const router = useRouter()
type StrategyTab = 'farm' | 'ranch'

const mergedIntoFarm = ['automation', 'fnos-coop', 'fnos-alt']

const activeTab = computed<StrategyTab>(() => {
  const tab = String(route.query.tab || '')
  if (tab === 'ranch')
    return 'ranch'
  if (tab === 'farm' || mergedIntoFarm.includes(tab))
    return 'farm'
  return route.meta.gameSpace === 'ranch' ? 'ranch' : 'farm'
})

function setTab(value: string) {
  if (value !== 'farm' && value !== 'ranch')
    return
  if (String(route.query.tab || '') !== value)
    router.replace({ query: { ...route.query, tab: value } })
}

// 旧链接统一改写成 ?tab=farm，避免地址栏仍显示已去掉的页签
watch(() => route.query.tab, (value) => {
  if (mergedIntoFarm.includes(String(value || '')))
    router.replace({ query: { ...route.query, tab: 'farm' } })
}, { immediate: true })
</script>

<template>
  <div class="strategy-hub page-stack">
    <PageTabs :value="activeTab" @update:value="setTab">
      <NTab name="farm">
        <span class="inline-flex items-center gap-2"><span class="i-carbon-sprout" />农场</span>
      </NTab>
      <NTab name="ranch">
        <span class="inline-flex items-center gap-2"><span class="i-fa-solid-paw" />牧场</span>
      </NTab>
    </PageTabs>
    <Settings v-if="activeTab !== 'ranch'" strategy-page />
    <RanchStrategy v-else />
  </div>
</template>
