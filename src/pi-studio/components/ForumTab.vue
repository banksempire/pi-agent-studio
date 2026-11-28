<script setup lang="ts">
import { useTabResources } from '@sf/composables/tabResources';
import { useHostedTab } from '@sf/composables/useHostedTab';
import { computed, nextTick, ref, watch } from 'vue';
import {
  archiveForumTopic,
  FORUM_STATUSES,
  type ForumEntry,
  type ForumStatus,
  focusEntry,
  forum,
  loadMoreEntries,
  refreshEntries,
  refreshTopics,
  releaseForum,
  selectTopic,
  setForumStatus,
} from '../forum';
import { fmtRelative } from '../jobText';

const props = defineProps<{ topic?: string; entryId?: number }>();

const actionError = ref('');
const confirmArchive = ref(false);
const archiving = ref(false);
const hostedTab = useHostedTab();

interface ForumNode {
  entry: ForumEntry;
  depth: number;
  replies: number;
}

const topicActive = computed(() => !!forum.selectedTopic);

const summary = computed(() => forum.topics.find((t) => t.topic === forum.selectedTopic) ?? null);

const unresolvedCount = computed(() => {
  const open = summary.value?.open ?? 0;
  const confirmed = summary.value?.confirmed ?? 0;
  return open + confirmed;
});

const remaining = computed(() => Math.max(0, forum.entryTotal - forum.entries.length));

const tree = computed<ForumNode[]>(() => {
  const entries = forum.entries;
  const byId = new Map(entries.map((e) => [e.id, e]));
  const depthOf = new Map<number, number>();
  const roots: ForumEntry[] = [];
  for (const e of entries) {
    if (!e.parent_id || !byId.has(e.parent_id)) {
      roots.push(e);
      depthOf.set(e.id, 0);
    }
  }
  const replyCount = new Map<number, number>();
  for (const e of entries) {
    const p = e.parent_id;
    if (p && byId.has(p)) replyCount.set(p, (replyCount.get(p) ?? 0) + 1);
  }
  const out: ForumNode[] = [];
  const queue = [...roots];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const e = queue.shift() as ForumEntry;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const depth = depthOf.get(e.id) ?? 0;
    out.push({ entry: e, depth, replies: replyCount.get(e.id) ?? 0 });
    for (const c of entries) {
      if (c.parent_id !== e.id || seen.has(c.id)) continue;
      depthOf.set(c.id, depth + 1);
      queue.push(c);
    }
  }
  return out;
});

function roleOf(e: ForumEntry): string {
  return e.author_info?.role ?? '';
}

function ageOf(e: ForumEntry): string {
  return typeof e.ts === 'number' ? fmtRelative(e.ts) : '';
}

function groundingSrc(e: ForumEntry): string {
  const g = e.grounding;
  if (!g) return '';
  return g.session_file ? `${g.session_file}${g.entry_id ? ` · ${g.entry_id}` : ''}` : (g.entry_id ?? '');
}

async function applyStatus(id: number, status: ForumStatus) {
  actionError.value = '';
  try {
    await setForumStatus(id, status);
    await refreshEntries();
  } catch (err) {
    actionError.value = String((err as Error)?.message ?? err);
  }
}

async function doArchive() {
  const topic = forum.selectedTopic;
  if (!topic || archiving.value) return;
  archiving.value = true;
  actionError.value = '';
  try {
    await archiveForumTopic(topic);
    confirmArchive.value = false;
    forum.archived = true;
    await refreshEntries();
  } catch (err) {
    actionError.value = String((err as Error)?.message ?? err);
  } finally {
    archiving.value = false;
  }
}

async function showMore() {
  actionError.value = '';
  await loadMoreEntries();
}

async function scrollToEntry(id: number | null) {
  if (!id) return;
  await nextTick();
  const doc = (hostedTab?.view.value ?? window).document;
  const el = doc.querySelector(`[data-forum-entry="${id}"]`);
  el?.scrollIntoView({ block: 'start' });
}

watch(
  () => forum.focusEntryId,
  (id) => {
    if (id === null || forum.entriesLoading) return;
    void scrollToEntry(id);
  },
);

watch(
  () => forum.entriesLoading,
  (loading) => {
    if (loading || forum.focusEntryId === null) return;
    void scrollToEntry(forum.focusEntryId);
  },
);

async function acquire(topic?: string) {
  confirmArchive.value = false;
  actionError.value = '';
  focusEntry(typeof props.entryId === 'number' ? props.entryId : null);
  void refreshTopics();
  await selectTopic((topic ?? '').trim());
  void scrollToEntry(forum.focusEntryId);
}

useTabResources({
  _on_tab_open_request_resources() {
    void acquire(props.topic);
  },
  _on_tab_states_change_reload_resources(change) {
    const prev = (change.prev ?? {}) as { topic?: string; entryId?: number };
    const next = (change.next ?? {}) as { topic?: string; entryId?: number };
    if ((prev.topic ?? '') !== (next.topic ?? '')) {
      void acquire(next.topic);
      return;
    }
    focusEntry(typeof next.entryId === 'number' ? next.entryId : null);
  },
  _on_tab_close_release_resources() {
    releaseForum();
  },
});
</script>

<template>
  <div class="forum-tab">
    <div v-if="!topicActive" class="forum-placeholder">
      <template v-if="forum.error">{{ forum.error }}</template>
      <template v-else-if="forum.loading">Loading forum…</template>
      <template v-else>Pick a topic in the Forum panel to read it here.</template>
    </div>
    <template v-else>
      <header class="forum-head">
        <div class="forum-head-main">
          <span class="forum-head-name">{{ forum.selectedTopic }}</span>
          <span v-if="forum.archived" class="forum-chip forum-chip--muted">archived</span>
        </div>
        <div class="forum-head-meta">
          <span>{{ summary?.open ?? 0 }} open</span>
          <span>{{ summary?.confirmed ?? 0 }} confirmed</span>
          <span>{{ summary?.total ?? forum.entryTotal }} roots</span>
          <span v-if="unresolvedCount > 0" class="forum-head-unresolved">{{ unresolvedCount }} unresolved</span>
        </div>
        <div v-if="!confirmArchive" class="forum-head-actions">
          <button
            class="forum-btn"
            type="button"
            :disabled="forum.archived"
            title="Archive this topic"
            @click="confirmArchive = true"
          >Archive</button>
        </div>
        <div v-else class="forum-confirm">
          <span class="forum-confirm-text">Archive this topic?</span>
          <button class="forum-btn forum-btn--danger" type="button" :disabled="archiving" @click="doArchive">
            {{ archiving ? 'Archiving…' : 'Archive' }}
          </button>
          <button class="forum-btn" type="button" :disabled="archiving" @click="confirmArchive = false">Cancel</button>
        </div>
      </header>
      <div v-if="actionError" class="forum-error forum-error--action">{{ actionError }}</div>
      <div v-else-if="forum.error" class="forum-error">{{ forum.error }}</div>
      <div class="forum-entries">
        <div v-if="forum.entriesLoading && forum.entries.length === 0" class="forum-placeholder">Loading entries…</div>
        <div v-else-if="tree.length === 0" class="forum-placeholder">No entries match this filter.</div>
        <template v-else>
          <article
            v-for="node in tree"
            :key="node.entry.id"
            class="forum-entry"
            :class="'forum-entry--d' + Math.min(node.depth, 6)"
            :data-forum-entry="node.entry.id"
          >
            <div class="forum-entry-head">
              <span class="forum-chip forum-chip--kind">{{ node.entry.kind || 'note' }}</span>
              <span class="forum-entry-id">#{{ node.entry.id }}</span>
              <span class="forum-author">{{ node.entry.author || 'unknown' }}</span>
              <span v-if="roleOf(node.entry)" class="forum-chip forum-chip--role">{{ roleOf(node.entry) }}</span>
              <span class="forum-age" :title="node.entry.ts ? new Date(node.entry.ts).toLocaleString() : undefined">
                {{ ageOf(node.entry) || '—' }}
              </span>
              <span v-if="node.entry.ref" class="forum-chip forum-chip--ref" :title="`ref: ${node.entry.ref}`">ref</span>
            </div>
            <div v-if="node.entry.title" class="forum-title">{{ node.entry.title }}</div>
            <div class="forum-body">{{ node.entry.body || '' }}</div>
            <blockquote v-if="node.entry.grounding?.excerpt" class="forum-grounding">
              <div class="forum-grounding-quote">{{ node.entry.grounding.excerpt }}</div>
              <div v-if="groundingSrc(node.entry)" class="forum-grounding-src">grounding: {{ groundingSrc(node.entry) }}</div>
            </blockquote>
            <div v-if="!node.entry.parent_id" class="forum-root-foot">
              <span class="forum-chip" :class="'forum-status--' + (node.entry.status || 'open')">
                {{ node.entry.status || 'open' }}
              </span>
              <span v-if="node.replies > 0" class="forum-replies">{{ node.replies }} {{ node.replies === 1 ? 'reply' : 'replies' }}</span>
              <div class="forum-status-ctl" role="group" aria-label="Set status">
                <button
                  v-for="s in FORUM_STATUSES"
                  :key="s"
                  class="forum-status-btn"
                  :class="{ 'forum-status-btn--on': (node.entry.status || 'open') === s }"
                  type="button"
                  :title="`Set status ${s}`"
                  @click="applyStatus(node.entry.id, s)"
                >{{ s }}</button>
              </div>
            </div>
          </article>
          <button
            v-if="remaining > 0"
            class="forum-more"
            type="button"
            :disabled="forum.entriesLoading"
            @click="showMore"
          >
            {{ forum.entriesLoading ? 'Loading…' : `Show more (${remaining} more)` }}
          </button>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.forum-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--sf-bg);
  user-select: text;
  -webkit-user-select: text;
}

.forum-placeholder {
  padding: 24px 16px;
  color: var(--sf-text-muted);
  font-size: 16px;
}

.forum-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 14px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--sf-border);
  background: var(--sf-panel-bg);
}

.forum-head-main {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.forum-head-name {
  font-weight: 600;
  font-size: 18px;
  color: var(--sf-text-bright);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.forum-head-meta {
  display: flex;
  gap: 10px;
  color: var(--sf-text-muted);
  font-size: 16px;
  font-variant-numeric: tabular-nums;
}

.forum-head-unresolved {
  color: var(--sf-danger);
}

.forum-head-actions {
  margin-left: auto;
}

.forum-confirm {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.forum-confirm-text {
  color: var(--sf-text-muted);
  font-size: 16px;
}

.forum-btn {
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 4px;
  color: var(--sf-text);
  font-family: var(--sf-font);
  font-size: 13px;
  padding: 3px 10px;
  cursor: pointer;
}

.forum-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

@media (hover: hover) {
  .forum-btn:not(:disabled):hover {
    background: var(--sf-hover-overlay);
    color: var(--sf-text-bright);
  }
}

.sf-root--mobile .forum-btn {
  font-size: 16px;
  padding: 8px 14px;
}

.forum-btn--danger {
  border-color: var(--sf-danger);
  color: var(--sf-danger);
}

.forum-error {
  padding: 6px 14px;
  font-size: 16px;
  color: var(--sf-danger);
  border-bottom: 1px solid var(--sf-border);
  white-space: pre-wrap;
}

.forum-entries {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.forum-entry {
  border: 1px solid var(--sf-border);
  border-radius: 8px;
  padding: 8px 12px;
  background: var(--sf-panel-bg);
}

.forum-entry--d1 {
  margin-left: 22px;
}

.forum-entry--d2 {
  margin-left: 44px;
}

.forum-entry--d3,
.forum-entry--d4,
.forum-entry--d5,
.forum-entry--d6 {
  margin-left: 66px;
}

.forum-entry-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 16px;
}

.forum-chip {
  display: inline-block;
  border: 1px solid var(--sf-border);
  border-radius: 999px;
  padding: 0 8px;
  font-size: 13px;
  line-height: 18px;
  color: var(--sf-text-muted);
  white-space: nowrap;
}

.forum-chip--kind {
  color: var(--sf-accent);
  border-color: color-mix(in srgb, var(--sf-accent) 50%, transparent);
}

.forum-chip--ref {
  color: var(--sf-text);
}

.forum-entry-id {
  color: var(--sf-text-muted);
  font-variant-numeric: tabular-nums;
}

.forum-author {
  color: var(--sf-text-bright);
  font-weight: 600;
}

.forum-chip--role {
  font-style: italic;
}

.forum-age {
  color: var(--sf-text-muted);
  font-variant-numeric: tabular-nums;
}

.forum-title {
  margin-top: 4px;
  font-weight: 600;
  color: var(--sf-text-bright);
}

.forum-body {
  margin-top: 4px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--sf-text);
  font-size: 16px;
}

.forum-grounding {
  margin: 8px 0 0;
  padding: 6px 10px;
  border-left: 3px solid var(--sf-accent);
  background: color-mix(in srgb, var(--sf-accent) 8%, transparent);
  border-radius: 0 6px 6px 0;
}

.forum-grounding-quote {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--sf-text);
  font-size: 15px;
  font-style: italic;
}

.forum-grounding-src {
  margin-top: 4px;
  color: var(--sf-text-muted);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.forum-root-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}

.forum-status--open {
  color: var(--sf-accent);
  border-color: var(--sf-accent);
}

.forum-status--confirmed {
  color: var(--sf-danger);
  border-color: var(--sf-danger);
}

.forum-status--addressed {
  color: var(--sf-status-ok, #7bd88f);
  border-color: var(--sf-status-ok, #7bd88f);
}

.forum-status--wontfix {
  color: var(--sf-text-muted);
}

.forum-replies {
  color: var(--sf-text-muted);
  font-size: 16px;
}

.forum-status-ctl {
  display: flex;
  gap: 4px;
  margin-left: auto;
}

.forum-status-btn {
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 4px;
  color: var(--sf-text-muted);
  font-family: var(--sf-font);
  font-size: 13px;
  padding: 2px 8px;
  cursor: pointer;
}

@media (hover: hover) {
  .forum-status-btn:hover {
    background: var(--sf-hover-overlay);
    color: var(--sf-text-bright);
  }
}

.forum-status-btn--on {
  border-color: var(--sf-accent);
  color: var(--sf-accent);
  background: color-mix(in srgb, var(--sf-accent) 12%, transparent);
}

.sf-root--mobile .forum-status-btn {
  font-size: 16px;
  padding: 6px 10px;
}

.forum-more {
  width: fit-content;
  margin: 2px auto 0;
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 8px;
  color: var(--sf-text-muted);
  font-family: var(--sf-font);
  font-size: 16px;
  padding: 6px 14px;
  cursor: pointer;
}

.forum-more:disabled {
  opacity: 0.6;
  cursor: default;
}

@media (hover: hover) {
  .forum-more:not(:disabled):hover {
    background: var(--sf-hover-overlay);
    color: var(--sf-text-bright);
  }
}
</style>
