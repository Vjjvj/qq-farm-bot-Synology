<script setup lang="ts">
import { NTab } from 'naive-ui/es/tabs'
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PageTabs from '@/components/PageTabs.vue'
import RanchStrategy from '@/views/RanchStrategy.vue'
import Settings from '@/views/Settings.vue'

// 统一「策略」页：农场（种植策略）、牧场、自动控制、大小号、活动设置。
// 从牧场侧栏「策略」（/ranch/strategy）进入默认选「牧场」，其余默认「农场」；?tab=farm|ranch|automation|fnos-coop|fnos-alt 可直接指定。
const route = useRoute()
const router = useRouter()
type StrategyTab = 'farm' | 'ranch' | 'automation' | 'fnos-coop' | 'fnos-alt'
type StrategySection = 'strategy' | 'automation' | 'fnos-coop' | 'fnos-alt'

const strategyTabs: StrategyTab[] = ['farm', 'ranch', 'automation', 'fnos-coop', 'fnos-alt']

const activeTab = computed<StrategyTab>(() => {
  const tab = String(route.query.tab || '')
  if (strategyTabs.includes(tab as StrategyTab))
    return tab as StrategyTab
  return route.meta.gameSpace === 'ranch' ? 'ranch' : 'farm'
})

const settingsSection = computed<StrategySection>(() => activeTab.value === 'farm' ? 'strategy' : activeTab.value as StrategySection)

function setTab(value: string) {
  if (!strategyTabs.includes(value as StrategyTab))
    return
  if (String(route.query.tab || '') !== value)
    router.replace({ query: { ...route.query, tab: value } })
}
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
      <NTab name="automation">
        <span class="inline-flex items-center gap-2"><span class="i-carbon-settings-adjust" />自动控制</span>
      </NTab>
      <NTab name="fnos-coop">
        <span class="inline-flex items-center gap-2"><span class="i-carbon-user-multiple" />大小号</span>
      </NTab>
      <NTab name="fnos-alt">
        <span class="inline-flex items-center gap-2"><span class="i-carbon-event" />活动设置</span>
      </NTab>
    </PageTabs>
    <Settings v-if="activeTab !== 'ranch'" strategy-page :strategy-section="settingsSection" />
    <RanchStrategy v-else />
  </div>
</template>
