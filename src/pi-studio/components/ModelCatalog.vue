<script setup lang="ts">
import SvgIcon from '@sf/components/SvgIcon.vue';
import { useTabResources } from '@sf/composables/tabResources';
import { kIsMobile, kWorkspace, type WorkspaceContext } from '@sf/composables/useWorkspace';
import type { Ref } from 'vue';
import { computed, inject, onMounted, ref, watch } from 'vue';
import type { ModelCatalogView, ModelInfo } from '../modelInfo';
import { loadModelCatalog, refreshModelCatalog } from '../modelInfo';
import { useChatStore } from '../store/chat';

const store = useChatStore();

const injectedMobile = inject<Ref<boolean> | null>(kIsMobile, null);
const isMobile = computed(() => injectedMobile?.value ?? false);
const ws = inject<WorkspaceContext | null>(kWorkspace, null);

function openTierConfig() {
  ws?.emitAppAction({ source: 'panel', action: 'open-tier-config' });
}

const catalog = ref<ModelCatalogView | null>(null);
const busy = ref(false);
const error = ref('');
const refreshErrors = ref<string[]>([]);
const filter = ref('');
const collapsed = ref(new Set<string>());
const selected = ref('');

watch(
  () => store.modelDefaultTick,
  () => void load(),
);

async function load(force = false) {
  error.value = '';
  try {
    const data: ModelCatalogView & { errors?: string[] } = force
      ? await refreshModelCatalog()
      : await loadModelCatalog();
    catalog.value = data;
    refreshErrors.value = data.errors ?? [];
    store.syncModelDefault(data);
  } catch (e) {
    if (!(e instanceof TypeError)) error.value = String((e as Error)?.message ?? e);
  }
}

useTabResources({
  _on_tab_open_request_resources() {
    void load();
  },
});

async function refresh() {
  if (busy.value) return;
  busy.value = true;
  try {
    await load(true);
  } finally {
    busy.value = false;
  }
}

function onRowClick(m: ModelInfo) {
  selected.value = `${m.provider}/${m.id}`;
  store.requestModelDetail(m, `${m.provider}/${m.id}` === defaultKey.value);
}

function toggleGroup(provider: string) {
  const next = new Set(collapsed.value);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  collapsed.value = next;
}

function isCollapsed(provider: string): boolean {
  return collapsed.value.has(provider);
}

function fmtContext(window: number): string {
  if (!window) return '—';
  return window >= 1000 ? `${Math.round(window / 1000).toLocaleString()}k` : String(window);
}

function fmtInput(m: ModelInfo): string {
  return m.input?.length ? m.input.join(' + ') : 'text';
}

function fmtCost(m: ModelInfo): string {
  const c = m.cost;
  if (!c) return '—';
  return `$${c.input.toFixed(2)} / $${c.output.toFixed(2)}`;
}

function fmtSubIn(m: ModelInfo): string {
  return fmtInput(m);
}

function fmtSubCtx(m: ModelInfo): string {
  const parts = [fmtContext(m.contextWindow)];
  if (m.maxTokens) parts.push(`${m.maxTokens.toLocaleString()} out`);
  return parts.join(' · ');
}

const providers = computed(() => {
  if (!catalog.value) return [];
  const q = filter.value.trim().toLowerCase();
  const groups: Array<{ provider: string; models: ModelInfo[] }> = [];
  for (const m of catalog.value.models) {
    if (
      q &&
      !`${m.provider}/${m.id}`.toLowerCase().includes(q) &&
      !(m.name ?? '').toLowerCase().includes(q)
    ) {
      continue;
    }
    let g = groups.find((x) => x.provider === m.provider);
    if (!g) {
      g = { provider: m.provider, models: [] };
      groups.push(g);
    }
    g.models.push(m);
  }
  return groups;
});

const defaultKey = computed(() => {
  const d = catalog.value?.default;
  return d ? `${d.provider}/${d.id}` : '';
});

const totalCount = computed(() => {
  const q = filter.value.trim().toLowerCase();
  if (!q) return catalog.value?.models.length ?? 0;
  return providers.value.reduce((n, g) => n + g.models.length, 0);
});
</script>

<template>
  <div class="model-catalog">
    <div class="model-catalog-bar">
      <input
        v-model="filter"
        class="model-catalog-filter"
        type="text"
        placeholder="Filter models…"
      >
      <span class="model-catalog-count">{{ totalCount }} models</span>
      <button
        class="model-catalog-config"
        data-testid="model-catalog-config"
        @click="openTierConfig"
      >
        Config
      </button>
      <button class="model-catalog-refresh" :disabled="busy" @click="refresh">
        {{ busy ? 'Refreshing…' : 'Refresh' }}
      </button>
    </div>
    <div v-if="error" class="model-catalog-note model-catalog-note--err">{{ error }}</div>
    <div v-else-if="refreshErrors.length" class="model-catalog-note">
      Refreshed with errors: {{ refreshErrors.join(', ') }}
    </div>
    <div class="model-catalog-body">
      <div v-for="g in providers" :key="g.provider" class="model-catalog-group">
        <div class="model-catalog-group-head" @click="toggleGroup(g.provider)">
          <span class="model-catalog-arrow" :class="{ 'model-catalog-arrow--expanded': !isCollapsed(g.provider) }"
          ><SvgIcon name="❯"
          /></span>
          <span class="model-catalog-group-label">{{ g.provider }}</span>
          <span class="model-catalog-group-count">{{ g.models.length }}</span>
        </div>
        <div v-if="!isCollapsed(g.provider)" class="model-catalog-rows">
          <div
            v-for="m in g.models"
            :key="`${m.provider}/${m.id}`"
            class="model-catalog-row model-catalog-row--clickable"
            :class="{ 'model-catalog-row--selected': `${m.provider}/${m.id}` === selected }"
            :title="`${m.provider}/${m.id}`"
            @click="onRowClick(m)"
          >
            <span class="model-catalog-name">
              {{ m.name || m.id }}
              <span v-if="`${m.provider}/${m.id}` === defaultKey" class="model-catalog-badge">default</span>
            </span>
            <span class="model-catalog-input">{{ fmtInput(m) }}</span>
            <span class="model-catalog-ctx">{{ fmtContext(m.contextWindow) }}</span>
            <span class="model-catalog-cost">{{ fmtCost(m) }}</span>
            <span v-if="isMobile" class="model-catalog-sub">
              <span class="model-catalog-sub-in">{{ fmtSubIn(m) }}</span>
              <span class="model-catalog-sub-ctx">{{ fmtSubCtx(m) }}</span>
            </span>
          </div>
        </div>
      </div>
      <div v-if="!providers.length && !error" class="model-catalog-empty">
        {{ catalog ? 'No models match the filter.' : 'Loading models…' }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.model-catalog {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--sf-bg);
}

.model-catalog-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--sf-border);
  flex-shrink: 0;
}

.model-catalog-filter {
  flex: 1;
  min-width: 120px;
  max-width: 320px;
  background: var(--sf-bg);
  border: 1px solid var(--sf-border);
  border-radius: 4px;
  color: var(--sf-text);
  font-family: var(--sf-font);
  font-size: 16px;
  padding: 5px 8px;
  outline: none;
}

.model-catalog-filter:focus {
  border-color: var(--sf-accent);
}

.model-catalog-count {
  color: var(--sf-text-muted);
  font-size: 16px;
  margin-right: auto;
}

.model-catalog-config {
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 4px;
  color: var(--sf-text);
  font-size: 16px;
  padding: 5px 14px;
  cursor: pointer;
}

.model-catalog-refresh {
  background: var(--sf-accent);
  border: 1px solid var(--sf-accent);
  border-radius: 4px;
  color: var(--sf-text-on-accent);
  font-size: 16px;
  padding: 5px 14px;
  cursor: pointer;
}

.model-catalog-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

@media (hover: hover) {
  .model-catalog-config:hover {
    box-shadow: inset 0 0 0 999px var(--sf-hover-overlay);
  }

  .model-catalog-refresh:not(:disabled):hover {
    box-shadow: inset 0 0 0 999px var(--sf-hover-overlay);
    color: var(--sf-text-on-accent);
  }
}

.model-catalog-note {
  padding: 6px 12px;
  font-size: 16px;
  color: var(--sf-text-muted);
  border-bottom: 1px solid var(--sf-border);
}

.model-catalog-note--err {
  color: var(--sf-danger);
}

.model-catalog-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.model-catalog-group-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 8px;
  cursor: pointer;
  user-select: none;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.4px;
  text-transform: uppercase;
  color: var(--sf-text-bright);
  background: var(--sf-bg-lighter);
  border-bottom: 1px solid var(--sf-border);
}

@media (hover: hover) {
  .model-catalog-group-head:hover {
    box-shadow:
      inset 0 0 0 999px var(--sf-hover-overlay),
      inset 0 1px 0 var(--sf-border),
      inset 0 -1px 0 var(--sf-border);
  }
}

.model-catalog-arrow {
  width: 16px;
  text-align: center;
  font-size: 16px;
  color: var(--sf-text);
  transition: transform 0.1s;
}

.model-catalog-arrow--expanded {
  transform: rotate(90deg);
}

.model-catalog-group-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-catalog-group-count {
  color: var(--sf-text-muted);
  font-weight: 400;
}

.model-catalog-row {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr) minmax(0, 0.7fr) minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  padding: 4px 12px;
  font-size: 16px;
}

.model-catalog-row--clickable {
  cursor: pointer;
}

.model-catalog-row--selected {
  background: var(--sf-selection);
}

.sf-root--mobile .model-catalog-row {
  grid-template:
    'name cost' auto
    'sub sub' auto / minmax(0, 1fr) auto;
  row-gap: 3px;
  min-height: 56px;
  padding: 8px 12px;
  align-content: center;
}

.sf-root--mobile .model-catalog-name {
  grid-area: name;
}

.sf-root--mobile .model-catalog-cost {
  grid-area: cost;
}

.sf-root--mobile .model-catalog-input,
.sf-root--mobile .model-catalog-ctx {
  display: none;
}

.sf-root--mobile .model-catalog-sub {
  grid-area: sub;
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  min-width: 0;
  color: var(--sf-text);
  font-size: 16px;
}

.sf-root--mobile .model-catalog-sub-in {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sf-root--mobile .model-catalog-sub-ctx {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}

@media (hover: hover) {
  .model-catalog-row--clickable:hover {
    box-shadow: inset 0 0 0 999px var(--sf-hover-overlay);
  }
}

.model-catalog-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-catalog-badge {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--sf-accent);
  color: var(--sf-text-on-accent);
  font-size: 14px;
}

.model-catalog-ctx,
.model-catalog-cost,
.model-catalog-input {
  color: var(--sf-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}

.model-catalog-empty {
  padding: 24px;
  text-align: center;
  color: var(--sf-text-muted);
}
</style>
