<script setup lang="ts">
import { useTabResources } from '@sf/composables/tabResources';
import { useHostedTab } from '@sf/composables/useHostedTab';
import { computed, nextTick, ref, watch } from 'vue';
import {
  applyTags as applyForumTags,
  type ForumEntry,
  focusEntry,
  forum,
  loadMoreEntries,
  refreshCensus,
  refreshTopics,
  releaseForum,
  selectTopic,
  toggleArchive as toggleForumArchive,
} from '../forum';
import { fmtRelative } from '../jobText';

const props = defineProps<{ topic?: string | number; entryId?: number }>();

const actionError = ref('');
const confirmArchive = ref(false);
const archiving = ref(false);
const tagInput = ref('');
const hostedTab = useHostedTab();

interface ForumNode {
  entry: ForumEntry;
  depth: number;
  replies: number;
}

const topicActive = computed(() => forum.selectedTopic !== null);

const selected = computed(() => forum.selectedTopic);

const currentTags = computed(() => selected.value?.tags ?? []);

const archived = computed(() => currentTags.value.includes('archived'));

const rootEntry = computed(() => {
  for (const e of forum.entries) if (!e.parent_id) return e;
  return null;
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

const replyNodes = computed<ForumNode[]>(() => tree.value.filter((n) => n.entry.id !== rootEntry.value?.id));

const activeGroups = computed(() => {
  const tags = currentTags.value;
  return (forum.census?.groups ?? []).filter((g) => g.tags.some((t) => tags.includes(t)));
});

const censusTagOptions = computed(() => (forum.census?.tags ?? []).map((t) => t.tag));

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

async function runApplyTags(add: string[], remove: string[]) {
  const topic = forum.selectedTopic;
  if (!topic) return;
  actionError.value = '';
  try {
    await applyForumTags(topic.slug || String(topic.id), add, remove);
  } catch (err) {
    actionError.value = String((err as Error)?.message ?? err);
  }
}

async function addTag() {
  const t = tagInput.value.trim().toLowerCase();
  if (!t) return;
  tagInput.value = '';
  if (currentTags.value.includes(t)) return;
  await runApplyTags([t], []);
}

function removeTag(tag: string) {
  if (archiving.value) return;
  void runApplyTags([], [tag]);
}

async function swapGroupMember(groupTags: string[], member: string) {
  const current = currentTags.value;
  const others = groupTags.filter((t) => t !== member && current.includes(t));
  if (current.includes(member) && others.length === 0) return;
  await runApplyTags([member], others);
}

async function doArchive() {
  const topic = forum.selectedTopic;
  if (!topic || archiving.value) return;
  archiving.value = true;
  actionError.value = '';
  try {
    await toggleForumArchive(topic.slug || String(topic.id));
    confirmArchive.value = false;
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

async function acquire(topic?: string | number) {
  confirmArchive.value = false;
  actionError.value = '';
  tagInput.value = '';
  focusEntry(typeof props.entryId === 'number' ? props.entryId : null);
  void refreshTopics();
  void refreshCensus();
  await selectTopic((topic ?? '').toString().trim());
  void scrollToEntry(forum.focusEntryId);
}

useTabResources({
  _on_tab_open_request_resources() {
    void acquire(props.topic);
  },
  _on_tab_states_change_reload_resources(change) {
    const prev = (change.prev ?? {}) as { topic?: string | number; entryId?: number };
    const next = (change.next ?? {}) as { topic?: string | number; entryId?: number };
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
          <span class="forum-head-name">{{ selected?.title || selected?.slug }}</span>
          <span v-for="tag in currentTags" :key="tag" class="forum-tag-chip" :class="{ 'forum-tag-chip--archived': tag === 'archived' }">{{ tag }}</span>
        </div>
        <div class="forum-head-meta">
          <span v-if="rootEntry?.author" class="forum-author">{{ rootEntry.author }}</span>
          <span
            class="forum-age"
            :title="rootEntry && typeof rootEntry.ts === 'number' ? new Date(rootEntry.ts).toLocaleString() : undefined"
          >{{ rootEntry ? ageOf(rootEntry) || '—' : '—' }}</span>
          <span>{{ Math.max(0, forum.entryTotal - 1) }} {{ forum.entryTotal - 1 === 1 ? 'reply' : 'replies' }}</span>
          <span>{{ forum.entryTotal }} entries</span>
        </div>
        <div v-if="!archived && !confirmArchive" class="forum-head-actions">
          <button
            class="forum-btn"
            type="button"
            title="Archive this topic (adds the 'archived' tag)"
            @click="confirmArchive = true"
          >Archive</button>
        </div>
        <div v-else-if="!archived && confirmArchive" class="forum-confirm">
          <span class="forum-confirm-text">Archive this topic?</span>
          <button class="forum-btn forum-btn--danger" type="button" :disabled="archiving" @click="doArchive">
            {{ archiving ? 'Archiving…' : 'Archive' }}
          </button>
          <button class="forum-btn" type="button" :disabled="archiving" @click="confirmArchive = false">Cancel</button>
        </div>
        <div v-else class="forum-head-actions">
          <button
            class="forum-btn"
            type="button"
            title="Remove the 'archived' tag"
            @click="doArchive"
          >Unarchive</button>
        </div>
      </header>
      <div class="forum-tags">
        <span v-for="tag in currentTags" :key="tag" class="forum-tag">
          <span class="forum-tag-name">{{ tag }}</span>
          <button
            class="forum-tag-x"
            type="button"
            :title="`Remove tag ${tag}`"
            @click="removeTag(tag)"
          >×</button>
        </span>
        <input
          v-model="tagInput"
          class="forum-tag-add"
          type="text"
          placeholder="add tag…"
          list="forum-tag-options"
          spellcheck="false"
          @keydown.enter.prevent="addTag"
        />
        <datalist id="forum-tag-options">
          <option v-for="t in censusTagOptions" :key="t" :value="t"></option>
        </datalist>
      </div>
      <div v-for="g in activeGroups" :key="g.name" class="forum-group-ctl">
        <span class="forum-group-name">{{ g.name }}</span>
        <div class="forum-group-seg" role="group" :aria-label="`Exclusive group ${g.name}`">
          <button
            v-for="m in g.tags"
            :key="m"
            class="forum-seg-btn"
            :class="{ 'forum-seg-btn--on': currentTags.includes(m) }"
            type="button"
            :title="`Set ${g.name}: ${m}`"
            @click="swapGroupMember(g.tags, m)"
          >{{ m }}</button>
        </div>
      </div>
      <div v-if="actionError" class="forum-error forum-error--action">{{ actionError }}</div>
      <div v-else-if="forum.error" class="forum-error">{{ forum.error }}</div>
      <div class="forum-entries">
        <div v-if="forum.entriesLoading && forum.entries.length === 0" class="forum-placeholder">Loading entries…</div>
        <div v-else-if="tree.length === 0" class="forum-placeholder">No entries yet.</div>
        <template v-else>
          <article v-if="rootEntry" class="forum-entry forum-entry--root forum-entry--d0" :data-forum-entry="rootEntry.id">
            <div class="forum-entry-head">
              <span class="forum-entry-id">#{{ rootEntry.id }}</span>
              <span class="forum-author">{{ rootEntry.author || 'unknown' }}</span>
              <span v-if="roleOf(rootEntry)" class="forum-chip forum-chip--role">{{ roleOf(rootEntry) }}</span>
              <span class="forum-age" :title="typeof rootEntry.ts === 'number' ? new Date(rootEntry.ts).toLocaleString() : undefined">
                {{ ageOf(rootEntry) || '—' }}
              </span>
              <span v-if="rootEntry.ref" class="forum-chip forum-chip--ref" :title="`ref: ${rootEntry.ref}`">ref</span>
            </div>
            <div class="forum-body">{{ rootEntry.body || '' }}</div>
            <blockquote v-if="rootEntry.grounding?.excerpt" class="forum-grounding">
              <div class="forum-grounding-quote">{{ rootEntry.grounding.excerpt }}</div>
              <div v-if="groundingSrc(rootEntry)" class="forum-grounding-src">grounding: {{ groundingSrc(rootEntry) }}</div>
            </blockquote>
          </article>
          <article
            v-for="node in replyNodes"
            :key="node.entry.id"
            class="forum-entry"
            :class="'forum-entry--d' + Math.min(node.depth, 6)"
            :data-forum-entry="node.entry.id"
          >
            <div class="forum-entry-head">
              <span class="forum-entry-id">#{{ node.entry.id }}</span>
              <span class="forum-author">{{ node.entry.author || 'unknown' }}</span>
              <span v-if="roleOf(node.entry)" class="forum-chip forum-chip--role">{{ roleOf(node.entry) }}</span>
              <span class="forum-age" :title="typeof node.entry.ts === 'number' ? new Date(node.entry.ts).toLocaleString() : undefined">
                {{ ageOf(node.entry) || '—' }}
              </span>
              <span v-if="node.entry.ref" class="forum-chip forum-chip--ref" :title="`ref: ${node.entry.ref}`">ref</span>
            </div>
            <div class="forum-body">{{ node.entry.body || '' }}</div>
            <blockquote v-if="node.entry.grounding?.excerpt" class="forum-grounding">
              <div class="forum-grounding-quote">{{ node.entry.grounding.excerpt }}</div>
              <div v-if="groundingSrc(node.entry)" class="forum-grounding-src">grounding: {{ groundingSrc(node.entry) }}</div>
            </blockquote>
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
  flex-wrap: wrap;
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

.forum-tag-chip {
  display: inline-block;
  border: 1px solid var(--sf-border);
  border-radius: 999px;
  padding: 0 8px;
  font-size: 13px;
  line-height: 18px;
  color: var(--sf-text-muted);
  white-space: nowrap;
}

.forum-tag-chip--archived {
  color: var(--sf-text-bright);
  border-color: var(--sf-danger);
  background: color-mix(in srgb, var(--sf-danger) 12%, transparent);
}

.forum-head-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  color: var(--sf-text-muted);
  font-size: 16px;
  font-variant-numeric: tabular-nums;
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

.forum-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 14px 4px;
}

.forum-tag {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--sf-border);
  border-radius: 999px;
  overflow: hidden;
  line-height: 20px;
}

.forum-tag-name {
  padding: 0 6px 0 8px;
  font-size: 13px;
  color: var(--sf-text-muted);
  white-space: nowrap;
}

.forum-tag-x {
  border: none;
  background: transparent;
  color: var(--sf-text-muted);
  font-family: var(--sf-font);
  font-size: 13px;
  padding: 0 8px 0 2px;
  cursor: pointer;
  line-height: 20px;
}

@media (hover: hover) {
  .forum-tag-x:hover {
    color: var(--sf-danger);
  }
}

.forum-tag-add {
  background: transparent;
  border: 1px solid var(--sf-border);
  border-radius: 999px;
  color: var(--sf-text);
  font-family: var(--sf-font);
  font-size: 13px;
  padding: 2px 10px;
  width: 130px;
}

.forum-tag-add:focus {
  outline: none;
  border-color: var(--sf-accent);
}

.sf-root--mobile .forum-tag-add {
  font-size: 16px;
  padding: 6px 12px;
}

.forum-group-ctl {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 14px 4px;
}

.forum-group-name {
  color: var(--sf-text-muted);
  font-size: 13px;
  min-width: 52px;
}

.forum-group-seg {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.forum-seg-btn {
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
  .forum-seg-btn:hover {
    background: var(--sf-hover-overlay);
    color: var(--sf-text-bright);
  }
}

.forum-seg-btn--on {
  border-color: var(--sf-accent);
  color: var(--sf-accent);
  background: color-mix(in srgb, var(--sf-accent) 12%, transparent);
}

.sf-root--mobile .forum-seg-btn {
  font-size: 16px;
  padding: 6px 10px;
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

.forum-entry--root {
  border-color: color-mix(in srgb, var(--sf-accent) 40%, transparent);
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
