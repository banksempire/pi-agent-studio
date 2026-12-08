<script setup lang="ts">
import Table from '@sf/components/Table.vue';
import { useTabResources } from '@sf/composables/tabResources';
import { kIsMobile, kWorkspace, type WorkspaceContext } from '@sf/composables/useWorkspace';
import type { TableColumn } from '@sf/types/table';
import { computed, inject, type Ref, ref, watch } from 'vue';
import type { ModelCatalogView, ModelInfo } from '../modelInfo';
import { loadModelCatalog, refreshModelCatalog } from '../modelInfo';
import { useChatStore } from '../store/chat';
import ProviderManagerDialog from './ProviderManagerDialog.vue';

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
const selected = ref('');
const showAll = ref(false);
const managerOpen = ref(false);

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

async function reloadAfterAuth() {
  error.value = '';
  try {
    const data: ModelCatalogView & { errors?: string[] } = await loadModelCatalog(true);
    catalog.value = data;
    refreshErrors.value = data.errors ?? [];
    store.syncModelDefault(data);
  } catch (e) {
    if (!(e instanceof TypeError)) error.value = String((e as Error)?.message ?? e);
  }
}

function openManager() {
  managerOpen.value = true;
}

interface CatalogRow extends Record<string, unknown> {
  key: string;
  id: string;
  provider: string;
  name: string;
  input: string;
  context: string;
  cost: string;
  detail: string;
  isDefault: boolean;
  model: ModelInfo;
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

function fmtSubCtx(m: ModelInfo): string {
  const parts = [fmtContext(m.contextWindow)];
  if (m.maxTokens) parts.push(`${m.maxTokens.toLocaleString()} out`);
  return parts.join(' · ');
}

const defaultKey = computed(() => {
  const d = catalog.value?.default;
  return d ? `${d.provider}/${d.id}` : '';
});

const universe = computed<ModelInfo[]>(() => {
  const c = catalog.value;
  if (!c) return [];
  if (c.allModels?.length) return c.allModels;
  return c.models.map((m) => ({ ...m, hasAuth: true }));
});

function catalogRow(m: ModelInfo): CatalogRow {
  const input = fmtInput(m);
  const ctx = fmtSubCtx(m);
  const cost = fmtCost(m);
  const detail = [input, ctx, cost].filter((x) => x !== '—').join(' · ');
  return {
    key: `${m.provider}/${m.id}`,
    id: m.id,
    provider: m.provider,
    name: m.name || m.id,
    input,
    context: fmtContext(m.contextWindow),
    cost,
    detail,
    isDefault: `${m.provider}/${m.id}` === defaultKey.value,
    model: m,
  };
}

const rows = computed<CatalogRow[]>(() => {
  const list = showAll.value ? universe.value : universe.value.filter((m) => m.hasAuth);
  return list.map(catalogRow);
});

const columns: TableColumn[] = [
  { key: 'provider', label: 'Provider', min: 80, sortable: true, filter: true, mobile: 'lead' },
  { key: 'name', label: 'Model', min: 130, sortable: true, mobile: 'title' },
  { key: 'input', label: 'Input', min: 80, sortable: true, align: 'right', mobile: 'hidden' },
  { key: 'context', label: 'Context', min: 90, sortable: true, align: 'right', mobile: 'sub' },
  { key: 'cost', label: 'Cost', min: 110, sortable: true, align: 'right', mobile: 'hidden' },
  { key: 'default', label: 'Default', min: 70, align: 'right', mobile: 'hidden' },
];

function rowClassOf(row: Record<string, unknown>): Record<string, boolean> {
  return {
    'model-catalog-row': true,
    'model-catalog-row--selected': String(row.key) === selected.value,
  };
}

function searchTextOf(row: Record<string, unknown>): string {
  return `${row.provider}/${row.id} ${row.name}`;
}

function rowTitleOf(row: Record<string, unknown>): string {
  return String(row.key);
}

function onRowClick(row: Record<string, unknown>) {
  const m = (row as CatalogRow).model;
  selected.value = String(row.key);
  store.requestModelDetail(m, String(row.key) === defaultKey.value);
}
</script>

<template>
  <div class="model-catalog">
    <div v-if="error" class="model-catalog-note model-catalog-note--err">{{ error }}</div>
    <div v-else-if="refreshErrors.length" class="model-catalog-note">
      Refreshed with errors: {{ refreshErrors.join(', ') }}
    </div>
    <Table
      class="model-catalog-table"
      :columns="columns"
      :rows="rows"
      row-key="key"
      searchable
      search-placeholder="Filter models…"
      :search-text="searchTextOf"
      :row-title="rowTitleOf"
      :row-class="rowClassOf"
      empty-text="No models."
      pager="none"
      @row-click="onRowClick"
    >
      <template #search-lead>
        <button
          class="model-catalog-toggle"
          data-testid="model-catalog-toggle"
          :title="showAll ? 'Show models with an API key only' : 'Show every model, including providers without a key'"
          @click="showAll = !showAll"
        >
          {{ showAll ? 'Available only' : 'All models' }}
        </button>
      </template>
      <template #search-end="{ filtered }">
        <span class="model-catalog-count" data-testid="model-catalog-count">{{ filtered }} models</span>
        <button class="model-catalog-config" data-testid="model-catalog-config" @click="openTierConfig">
          Config
        </button>
        <button class="model-catalog-add" data-testid="model-catalog-add" @click="openManager">Add</button>
        <button class="model-catalog-refresh" data-testid="model-catalog-refresh" :disabled="busy" @click="refresh">
          {{ busy ? 'Refreshing…' : 'Refresh' }}
        </button>
      </template>
      <template #cell-name="{ row }">
        <span class="model-catalog-name"
          >{{ row.name }}<span v-if="isMobile && row.isDefault" class="model-catalog-badge">default</span></span
        >
      </template>
      <template #cell-context="{ row }">
        <span class="model-catalog-ctxcell">{{ isMobile ? row.detail : row.context }}</span>
      </template>
      <template #cell-default="{ row }">
        <span v-if="row.isDefault && !isMobile" class="model-catalog-badge">default</span>
      </template>
      <template #empty="{ filtered }">
        {{ !catalog ? 'Loading models…' : filtered ? 'No models match the filter.' : 'No models available.' }}
      </template>
    </Table>
    <ProviderManagerDialog v-if="managerOpen" @close="managerOpen = false" @changed="reloadAfterAuth" />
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

.model-catalog-table {
  flex: 1;
  min-height: 0;
}

.model-catalog-count {
  color: var(--sf-text-muted);
  font-size: 16px;
  white-space: nowrap;
}

.model-catalog-toggle,
.model-catalog-config,
.model-catalog-add {
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 4px;
  color: var(--sf-text);
  font-size: 16px;
  padding: 5px 14px;
  cursor: pointer;
  white-space: nowrap;
}

.model-catalog-refresh {
  background: var(--sf-accent);
  border: 1px solid var(--sf-accent);
  border-radius: 4px;
  color: var(--sf-text-on-accent);
  font-size: 16px;
  padding: 5px 14px;
  cursor: pointer;
  white-space: nowrap;
}

.model-catalog-refresh:disabled {
  opacity: 0.6;
  cursor: default;
}

@media (hover: hover) {
  .model-catalog-toggle:hover,
  .model-catalog-config:hover,
  .model-catalog-add:hover {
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
  flex-shrink: 0;
}

.model-catalog-note--err {
  color: var(--sf-danger);
}

.model-catalog-name,
.model-catalog-ctxcell {
  display: block;
  min-width: 0;
}

.model-catalog-badge {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--sf-accent);
  color: var(--sf-text-on-accent);
  font-size: 14px;
}

.sf-root--mobile .model-catalog-count {
  display: none;
}

.sf-root--mobile .model-catalog-badge {
  margin-left: 6px;
}

.sf-root--mobile .model-catalog-toggle,
.sf-root--mobile .model-catalog-config,
.sf-root--mobile .model-catalog-add,
.sf-root--mobile .model-catalog-refresh {
  font-size: 13px;
  padding: 4px 10px;
}
</style>
