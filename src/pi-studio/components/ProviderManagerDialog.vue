<script setup lang="ts">
import PanelList from '@sf/components/PanelList.vue';
import PopupDialog from '@sf/components/PopupDialog.vue';
import type { PanelListAdd, PanelListItem } from '@sf/types/panel';
import type { PopupAction, PopupDocument, PopupValues } from '@sf/types/popup';
import { computed, ref } from 'vue';
import { type AuthProviderEntry, addProviderKey, loadAuthProviders, removeProviderKey } from '../modelInfo';

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'changed'): void;
}>();

const providers = ref<AuthProviderEntry[]>([]);
const loadError = ref('');
const actionError = ref('');
const busy = ref(false);

const keyed = computed(() => providers.value.filter((p) => p.hasKey));
const unkeyed = computed(() => providers.value.filter((p) => !p.hasKey));

const items = computed<PanelListItem[]>(() =>
  keyed.value.map((p) => ({
    id: p.id,
    label: p.id,
    lines: [{ text: 'API key stored', muted: true }],
    buttons: [{ id: 'remove', icon: '✕', title: `Remove API key for ${p.id}`, danger: true }],
  })),
);

const addSection = computed<PanelListAdd | undefined>(() =>
  unkeyed.value.length ? { options: unkeyed.value.map((p) => ({ id: p.id, label: p.id })) } : undefined,
);

async function loadProviders() {
  loadError.value = '';
  try {
    providers.value = await loadAuthProviders();
  } catch (e) {
    if (!(e instanceof TypeError)) loadError.value = String((e as Error)?.message ?? e);
  }
}

void loadProviders();

const managerError = computed(() => loadError.value || actionError.value);

const managerDoc = computed<PopupDocument>(() => ({
  title: 'Provider API keys',
  h1: [{ id: 'providers', title: 'Providers', h2: [] }],
  actions: [{ id: 'close', label: 'Close', tone: 'accent', close: true }],
}));

async function onRemove(item: PanelListItem) {
  actionError.value = '';
  busy.value = true;
  try {
    await removeProviderKey(item.id);
    await loadProviders();
    emit('changed');
  } catch (e) {
    if (!(e instanceof TypeError)) actionError.value = String((e as Error)?.message ?? e);
  } finally {
    busy.value = false;
  }
}

const addOpen = ref(false);
const addProvider = ref('');
const apiKey = ref('');
const addBusy = ref(false);
const addError = ref('');

function openAdd(optionId?: string) {
  addError.value = '';
  apiKey.value = '';
  addProvider.value = optionId ?? (unkeyed.value.length ? unkeyed.value[0].id : '');
  addOpen.value = true;
}

const addValues = computed({
  get: (): PopupValues => ({ provider: addProvider.value, apiKey: apiKey.value }),
  set: (next) => {
    if (next.provider !== undefined) addProvider.value = String(next.provider);
    if (next.apiKey !== undefined) apiKey.value = String(next.apiKey);
  },
});

const addActions = computed((): PopupAction[] => [
  { id: 'cancel', label: 'Cancel', close: true, disabled: addBusy.value },
  {
    id: 'add',
    label: addBusy.value ? 'Saving…' : 'Add',
    tone: 'accent',
    close: false,
    disabled: addBusy.value,
  },
]);

const addDoc = computed<PopupDocument>(() => ({
  title: 'Add API key',
  h1: [
    {
      id: 'add-key',
      title: 'Add API key',
      h2: [
        {
          title: 'Provider',
          fields: [
            {
              key: 'provider',
              type: 'select',
              label: 'Provider',
              id: 'auth-provider',
              options: unkeyed.value.map((p) => ({ value: p.id, label: p.id })),
            },
          ],
        },
        {
          title: 'API key',
          fields: [
            {
              key: 'apiKey',
              type: 'password',
              label: 'API key',
              id: 'auth-api-key',
              placeholder: 'sk-…',
              spellcheck: false,
            },
          ],
        },
      ],
    },
  ],
  actions: addActions.value,
}));

async function submitAdd() {
  if (!addProvider.value || !apiKey.value.trim()) {
    addError.value = 'Provider and API key are required.';
    return;
  }
  addBusy.value = true;
  addError.value = '';
  try {
    await addProviderKey(addProvider.value, apiKey.value);
    addOpen.value = false;
    apiKey.value = '';
    await loadProviders();
    emit('changed');
  } catch (e) {
    if (!(e instanceof TypeError)) addError.value = String((e as Error)?.message ?? e);
  } finally {
    addBusy.value = false;
  }
}
</script>

<template>
  <PopupDialog
    :doc="managerDoc"
    :open="true"
    :error="managerError"
    :busy="busy"
    :disable-close="busy"
    @close="emit('close')"
  >
    <template #preamble>
      <div class="pmd-list" data-testid="provider-manager-list">
        <PanelList
          :items="items"
          :add="addSection"
          :empty="managerError ? '' : 'No API keys stored.'"
          @button="(item, id) => (id === 'remove' ? onRemove(item) : undefined)"
          @add="(optionId) => openAdd(optionId ?? undefined)"
        />
      </div>
    </template>
  </PopupDialog>
  <PopupDialog
    v-model:open="addOpen"
    v-model:values="addValues"
    :doc="addDoc"
    :error="addError"
    :busy="addBusy"
    :disable-close="addBusy"
    @action="(id) => (id === 'add' ? submitAdd() : undefined)"
  />
</template>

<style scoped>
.pmd-list {
  min-height: 60px;
}
</style>
