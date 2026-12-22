<script setup lang="ts">
import PopupDialog from '@sf/components/PopupDialog.vue';
import Framework, { type FrameworkAction } from '@sf/Framework.vue';
import { registerUtilityMenu } from '@sf/registry';
import type { PopupDocument, PopupH3, PopupOption, PopupOptionGroup, PopupValues } from '@sf/types/popup';
import { computed, nextTick, ref, watch } from 'vue';
import PeakHoursDialog from '../components/PeakHoursDialog.vue';
import '../workspaceStorage';
import { confirmDocument, confirmState, settleConfirm } from '../confirm';
import { refreshAll as refreshForumAll } from '../forum';
import { layout } from '../layout/loadLayout';
import { appendForumTagToFilter, handlePanelAction, usePanelDialogs } from '../layout/panelData';
import { refreshModelCatalog } from '../modelInfo';
import type { PeakHourEntry } from '../peakHours';
import { type SessionSyncState, SYNC_STATES, useChatStore } from '../store/chat';

const store = useChatStore();
const dialogs = usePanelDialogs();

registerUtilityMenu('session-filter', () =>
  SYNC_STATES.map((s) => ({
    id: s,
    label: s,
    iconKind: 'check' as const,
    selected: store.stateFilter[s],
  })),
);

function onAction(e: FrameworkAction) {
  const placement = { windowId: e.auxWindow ?? 0 };
  switch (e.action) {
    case 'new-chat':
      void store.newChat(placement);
      break;
    case 'open-model-catalog':
      store.openModelCatalog(placement);
      break;
    case 'open-peak-hours':
      store.openPeakHours(placement);
      break;
    case 'open-jobs':
      store.openJobs(placement);
      break;
    case 'about':
      aboutOpen.value = true;
      break;
    case 'edit-job':
      if (store.selectedJob) store.openJobEditor(store.selectedJob.id);
      break;
    case 'refresh-model-catalog':
      void refreshModelCatalog().catch(() => {});
      break;
    case 'session-filter':
      if (typeof e.payload === 'string') store.toggleStateFilter(e.payload as SessionSyncState);
      break;
    case 'forum-refresh':
      void refreshForumAll();
      break;
    case 'forum-compose':
      store.openForumTopic('', placement, 'compose');
      break;
    case 'forum-groups':
      store.openForumTopic('', placement, 'groups');
      break;
    case 'forum-tags':
      if (typeof e.payload === 'string') appendForumTagToFilter(e.payload);
      break;
    case 'session-read-all':
      void store.markAllRead();
      break;
    default:
      if (e.source === 'panel') handlePanelAction(e.action, e.payload);
  }
}

watch(
  () => dialogs.renameDialog.open,
  (open) => {
    if (open) void nextTick().then(() => document.getElementById('session-name-input')?.focus());
  },
);

const renameValues = computed({
  get: (): PopupValues => ({ name: dialogs.renameDialog.value }),
  set: (next) => {
    if (next.name !== undefined) dialogs.renameDialog.value = String(next.name);
  },
});

const renameDoc = computed(
  (): PopupDocument => ({
    title: 'Rename',
    h1: [
      {
        id: 'rename',
        title: 'Rename',
        h2: [
          {
            title: 'Rename',
            fields: [
              {
                key: 'name',
                type: 'input',
                label: 'Session name',
                placeholder: 'Session name',
                id: 'session-name-input',
                inputClass: 'sf-dialog-input',
                spellcheck: false,
              },
            ],
          },
        ],
      },
    ],
    actions: [
      { id: 'cancel', label: 'Cancel', close: true },
      { id: 'save', label: 'Save', tone: 'danger', close: false },
    ],
  }),
);

const confirmDoc = computed(() => confirmDocument());

const TIER_KEYS = ['high', 'mid', 'low'] as const;

const TIER_LABELS: Record<(typeof TIER_KEYS)[number], string> = {
  high: 'High',
  mid: 'Mid',
  low: 'Low',
};

const tierValues = computed({
  get: (): PopupValues => dialogs.tierDialog.values,
  set: (next) => dialogs.setTierValues(next),
});

const tierDoc = computed((): PopupDocument => {
  const groups: PopupOptionGroup[] = [];
  for (const m of dialogs.tierDialog.models) {
    let g = groups.find((x) => x.group === m.provider);
    if (!g) {
      g = { group: m.provider, options: [] };
      groups.push(g);
    }
    g.options.push({ value: `${m.provider}/${m.id}`, label: m.name || m.id });
  }
  const listed = new Set(groups.flatMap((g) => g.options.map((o) => String(o.value).toLowerCase())));
  const staleOptions: PopupOption[] = [];
  for (const t of TIER_KEYS) {
    const model = String(dialogs.tierDialog.values[`${t}-model`] ?? '');
    if (
      !model ||
      listed.has(model.toLowerCase()) ||
      staleOptions.some((o) => String(o.value).toLowerCase() === model.toLowerCase())
    ) {
      continue;
    }
    staleOptions.push({ value: model, label: model, disabled: true });
  }
  const modelOptions: PopupOptionGroup[] = [
    { group: 'Model', options: [{ value: '', label: '(select a model)', disabled: true }] },
    ...groups,
    ...(staleOptions.length > 0 ? [{ group: 'Unavailable', options: staleOptions }] : []),
  ];
  const errorTier = /tiers\.(high|mid|low)/.exec(dialogs.tierDialog.error)?.[1];
  const h3: PopupH3[] = TIER_KEYS.map((t) => {
    const model = String(dialogs.tierDialog.values[`${t}-model`] ?? '');
    const entry = dialogs.tierDialog.models.find((m) => `${m.provider}/${m.id}` === model);
    const thinkingOptions: PopupOption[] = [{ value: '', label: '(inherit session)' }];
    for (const l of entry?.thinkingLevels ?? []) thinkingOptions.push({ value: l, label: l });
    return {
      title: TIER_LABELS[t],
      fields: [
        {
          key: `${t}-model`,
          type: 'select',
          label: 'Model',
          id: `tier-${t}-model`,
          line: 1,
          options: modelOptions,
          blankLabel: '(select a model)',
          hint: errorTier
            ? errorTier === t
              ? dialogs.tierDialog.error
              : undefined
            : t === 'high'
              ? dialogs.tierDialog.error || dialogs.tierDialog.notice || undefined
              : undefined,
          hintTone: (errorTier ?? 'high') === t && dialogs.tierDialog.error ? 'error' : undefined,
        },
        {
          key: `${t}-thinking`,
          type: 'select',
          label: 'Thinking level',
          id: `tier-${t}-thinking`,
          line: 1,
          options: thinkingOptions,
          blankLabel: '(inherit session)',
        },
      ],
    };
  });
  return {
    title: 'Model Configs',
    h1: [
      {
        id: 'model-tiers',
        title: 'Model Tier for Sub-agents',
        h2: [{ title: 'Model Tier for Sub-agents', fields: [], h3 }],
      },
    ],
    actions: [
      { id: 'cancel', label: 'Cancel', close: true, disabled: dialogs.tierDialog.busy },
      {
        id: 'save',
        label: dialogs.tierDialog.busy ? 'Saving…' : 'Save',
        tone: 'accent',
        disabled: dialogs.tierDialog.busy,
        close: false,
      },
    ],
  };
});

const aboutOpen = ref(false);
const aboutDoc = computed<PopupDocument>(() => ({
  title: 'About pi-agent-studio',
  h1: [
    {
      id: 'about',
      title: 'About',
      h2: [
        {
          title: 'About',
          fields: [
            {
              key: 'text',
              type: 'info',
              text: 'pi-agent-studio — browser UI for pi agents, sessions and scheduled jobs.',
            },
          ],
        },
      ],
    },
  ],
  actions: [{ id: 'ok', label: 'OK', tone: 'accent', close: true }],
}));

const peakEntry = ref<PeakHourEntry | null>(null);
watch(
  () => dialogs.peakDialog.open,
  (open) => {
    if (!open) {
      peakEntry.value = null;
      return;
    }
    const id = dialogs.peakDialog.entryId;
    peakEntry.value = id ? (store.peakHours.find((e) => e.id === id) ?? null) : null;
  },
);
</script>

<template>
  <Framework
    :layout="layout"
    @action="onAction"
    @workspace-ready="store.bindWorkspace"
  >
    <template #overlay>
      <PopupDialog
        v-model:open="dialogs.renameDialog.open"
        v-model:values="renameValues"
        :doc="renameDoc"
        @action="(id) => (id === 'save' ? dialogs.confirmRename() : undefined)"
      />

      <PopupDialog
        v-model:open="dialogs.tierDialog.open"
        v-model:values="tierValues"
        :doc="tierDoc"
        wide
        :busy="dialogs.tierDialog.busy"
        :disable-close="dialogs.tierDialog.busy"
        @action="(id) => (id === 'save' ? dialogs.saveTiers() : undefined)"
      />

      <PopupDialog
        v-model:open="confirmState.open"
        :doc="confirmDoc"
        @action="(id) => settleConfirm(id === 'confirm')"
      />

      <PopupDialog v-model:open="aboutOpen" :doc="aboutDoc" />

      <PeakHoursDialog
        v-if="dialogs.peakDialog.open"
        :entry="peakEntry"
        :model-key="dialogs.peakModelKey.value"
        :model-choices="[]"
        @close="dialogs.closePeakDialog()"
        @saved="dialogs.onPeakSaved()"
      />
    </template>
  </Framework>
</template>
