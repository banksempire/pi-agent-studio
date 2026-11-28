import { reactive } from 'vue';
import { api } from './api';

export interface ForumGrounding {
  excerpt?: string;
  session_file?: string;
  entry_id?: string;
}

export interface ForumAuthorInfo {
  role?: string;
  session?: string;
  node?: string;
  item?: string;
  model?: string;
}

export interface ForumTopicRow {
  id: number;
  slug: string;
  title: string;
  tags: string[];
  replyCount: number;
  entryCount: number;
  lastTs: number;
  author: string | null;
  archived?: boolean;
}

export interface ForumEntry {
  id: number;
  slug?: string;
  title?: string;
  body?: string;
  author?: string;
  ts?: number;
  parent_id?: number | null;
  tags?: string[];
  grounding?: ForumGrounding | null;
  ref?: string | null;
  author_info?: ForumAuthorInfo | null;
}

export interface ForumTopicMeta {
  id: number;
  slug: string;
  title: string;
  tags: string[];
}

export interface ForumTopicPage {
  topic: ForumTopicMeta;
  total: number;
  offset: number;
  limit: number;
  entries: ForumEntry[];
}

export interface ForumTagCount {
  tag: string;
  count: number;
}

export interface ForumTagGroup {
  name: string;
  tags: string[];
}

export interface ForumTagCensus {
  tags: ForumTagCount[];
  groups: ForumTagGroup[];
}

export interface ForumTopicRef {
  id: number;
  slug: string;
  tags: string[];
}

export const FORUM_PAGE_SIZE = 200;
export const FORUM_ARCHIVED_TAG = 'archived';

const withArchivedFlag = (row: ForumTopicRow): ForumTopicRow => ({
  ...row,
  archived: Array.isArray(row.tags) && row.tags.includes(FORUM_ARCHIVED_TAG),
});

export async function loadForumTopics(filter: string): Promise<ForumTopicRow[]> {
  const q = new URLSearchParams();
  const f = filter.trim();
  if (f) q.set('filter', f);
  const j = await api<{ rows?: ForumTopicRow[] }>(`/api/forum/topics?${q.toString()}`);
  return (Array.isArray(j.rows) ? j.rows : []).map(withArchivedFlag);
}

export async function loadForumTopic(
  topic: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<ForumTopicPage> {
  const q = new URLSearchParams();
  q.set('offset', String(Math.max(0, opts.offset ?? 0)));
  q.set('limit', String(Math.max(1, opts.limit ?? FORUM_PAGE_SIZE)));
  return await api<ForumTopicPage>(`/api/forum/topic/${encodeURIComponent(topic)}?${q.toString()}`);
}

export async function loadForumCensus(): Promise<ForumTagCensus> {
  const j = await api<Partial<ForumTagCensus>>('/api/forum/tags');
  return {
    tags: Array.isArray(j.tags) ? j.tags : [],
    groups: Array.isArray(j.groups) ? j.groups : [],
  };
}

export async function applyForumTags(topic: string, add: string[], remove: string[]): Promise<ForumTopicRef> {
  const j = await api<{ ok?: boolean; topic?: ForumTopicRef }>('/api/forum/tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic, add, remove }),
  });
  return {
    id: j.topic?.id ?? 0,
    slug: j.topic?.slug ?? topic,
    tags: Array.isArray(j.topic?.tags) ? (j.topic?.tags as string[]) : [],
  };
}

export async function setForumGroup(
  group: string,
  tags: string[],
  dissolve = false,
): Promise<ForumTagGroup & { dissolved: boolean }> {
  const j = await api<{ ok?: boolean; group?: { group?: string; tags?: string[]; dissolved?: boolean } }>(
    '/api/forum/groups',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ group, tags, dissolve }),
    },
  );
  return {
    name: j.group?.group ?? group,
    tags: Array.isArray(j.group?.tags) ? (j.group?.tags as string[]) : [],
    dissolved: j.group?.dissolved === true,
  };
}

interface ForumState {
  topics: ForumTopicRow[];
  filter: string;
  filterDraft: string;
  selectedTopic: ForumTopicMeta | null;
  entries: ForumEntry[];
  entryTotal: number;
  entryOffset: number;
  census: ForumTagCensus | null;
  error: string;
  loading: boolean;
  entriesLoading: boolean;
  focusEntryId: number | null;
}

export const forum = reactive<ForumState>({
  topics: [],
  filter: '',
  filterDraft: '',
  selectedTopic: null,
  entries: [],
  entryTotal: 0,
  entryOffset: 0,
  census: null,
  error: '',
  loading: false,
  entriesLoading: false,
  focusEntryId: null,
});

function errorMessage(e: unknown): string {
  const raw = String((e as Error)?.message ?? e);
  if (raw.includes('no forum store configured'))
    return 'Forum unavailable — the backend has no forum store configured.';
  if (e instanceof TypeError) return 'Forum unavailable — backend connection failed.';
  return raw;
}

export function setFilterDraft(value: string): void {
  forum.filterDraft = typeof value === 'string' ? value : '';
}

export function setForumFilter(value?: string): void {
  forum.filter = typeof value === 'string' ? value.trim() : forum.filterDraft.trim();
  forum.filterDraft = forum.filter;
  void refreshTopics();
}

let topicsReq = 0;

export async function refreshTopics(): Promise<void> {
  const seq = ++topicsReq;
  forum.loading = true;
  try {
    const topics = await loadForumTopics(forum.filter);
    if (seq !== topicsReq) return;
    forum.topics = topics;
    forum.error = '';
  } catch (e) {
    if (seq !== topicsReq) return;
    forum.topics = [];
    forum.error = errorMessage(e);
  } finally {
    if (seq === topicsReq) forum.loading = false;
  }
}

let censusReq = 0;

export async function refreshCensus(): Promise<void> {
  const seq = ++censusReq;
  try {
    const census = await loadForumCensus();
    if (seq !== censusReq) return;
    forum.census = census;
  } catch {
    if (seq === censusReq) forum.census = null;
  }
}

let entriesReq = 0;

export async function refreshEntries(): Promise<void> {
  const topic = forum.selectedTopic;
  if (!topic) return;
  const ref = topic.slug || String(topic.id);
  const seq = ++entriesReq;
  forum.entriesLoading = true;
  try {
    const page = await loadForumTopic(ref, {
      offset: 0,
      limit: Math.max(FORUM_PAGE_SIZE, forum.entries.length),
    });
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    forum.selectedTopic = page.topic;
    forum.entries = Array.isArray(page.entries) ? page.entries : [];
    forum.entryTotal = page.total ?? forum.entries.length;
    forum.entryOffset = forum.entries.length;
    forum.error = '';
  } catch (e) {
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    forum.error = errorMessage(e);
    forum.entries = [];
    forum.entryTotal = 0;
    forum.entryOffset = 0;
  } finally {
    if ((forum.selectedTopic?.slug ?? '') === topic.slug && seq === entriesReq) {
      forum.entriesLoading = false;
    }
  }
}

export async function selectTopic(idOrSlug: string | number): Promise<void> {
  const ref = String(idOrSlug ?? '').trim();
  forum.error = '';
  forum.focusEntryId = null;
  if (!ref) {
    forum.selectedTopic = null;
    forum.entries = [];
    forum.entryTotal = 0;
    forum.entryOffset = 0;
    return;
  }
  const optimistic: ForumTopicMeta = {
    id: /^\d+$/.test(ref) ? Number.parseInt(ref, 10) : 0,
    slug: /^\d+$/.test(ref) ? ref : ref,
    title: '',
    tags: [],
  };
  forum.selectedTopic = optimistic;
  forum.entries = [];
  forum.entryTotal = 0;
  forum.entryOffset = 0;
  await refreshEntries();
}

export async function loadMoreEntries(): Promise<void> {
  const topic = forum.selectedTopic;
  if (!topic || forum.entriesLoading) return;
  if (forum.entries.length >= forum.entryTotal) return;
  const ref = topic.slug || String(topic.id);
  const seq = entriesReq;
  forum.entriesLoading = true;
  try {
    const page = await loadForumTopic(ref, { offset: forum.entries.length });
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    const known = new Set(forum.entries.map((e) => e.id));
    for (const e of page.entries ?? []) if (!known.has(e.id)) forum.entries.push(e);
    forum.entryTotal = page.total ?? forum.entryTotal;
    forum.entryOffset = forum.entries.length;
    forum.error = '';
  } catch (e) {
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    forum.error = errorMessage(e);
  } finally {
    if ((forum.selectedTopic?.slug ?? '') === topic.slug && seq === entriesReq) {
      forum.entriesLoading = false;
    }
  }
}

export async function applyTags(
  topic: string | number,
  add: string[],
  remove: string[],
): Promise<ForumTopicRef | null> {
  const ref = String(topic ?? '').trim();
  if (!ref) return null;
  const result = await applyForumTags(ref, add, remove);
  if (
    forum.selectedTopic &&
    (forum.selectedTopic.slug === result.slug || forum.selectedTopic.id === result.id)
  ) {
    forum.selectedTopic = { ...forum.selectedTopic, tags: result.tags };
  }
  await refreshEntries();
  void refreshTopics();
  void refreshCensus();
  return result;
}

export async function setGroup(group: string, tags: string[], dissolve = false): Promise<void> {
  await setForumGroup(group, tags, dissolve);
  void refreshCensus();
  void refreshTopics();
}

export async function toggleArchive(topic: string | number): Promise<ForumTopicRef | null> {
  const ref = String(topic ?? '').trim();
  if (!ref) return null;
  const current = forum.selectedTopic;
  const archived =
    current && (current.slug === ref || String(current.id) === ref)
      ? current.tags.includes(FORUM_ARCHIVED_TAG)
      : false;
  return archived
    ? await applyTags(ref, [], [FORUM_ARCHIVED_TAG])
    : await applyTags(ref, [FORUM_ARCHIVED_TAG], []);
}

export async function refreshAll(): Promise<void> {
  await refreshTopics();
  void refreshCensus();
  if (forum.selectedTopic) await refreshEntries();
}

let refreshTimer: number | null = null;

export function scheduleRefresh(): void {
  if (refreshTimer !== null) return;
  refreshTimer = window.setTimeout(() => {
    refreshTimer = null;
    void refreshAll().catch(() => {});
  }, 350);
}

export function focusEntry(id: number | null): void {
  forum.focusEntryId = id && id > 0 ? id : null;
}

export function releaseForum(): void {
  forum.selectedTopic = null;
  forum.entries = [];
  forum.entryTotal = 0;
  forum.entryOffset = 0;
  forum.focusEntryId = null;
  if (refreshTimer !== null) {
    window.clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

let topicsRequested = false;

export function ensureTopicsLoaded(): void {
  if (topicsRequested || forum.loading) return;
  topicsRequested = true;
  window.setTimeout(() => {
    void refreshTopics();
    void refreshCensus();
  }, 0);
}
