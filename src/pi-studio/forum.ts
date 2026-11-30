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
export const FORUM_TOPICS_PAGE_SIZE = 100;
export const FORUM_ARCHIVED_TAG = 'archived';

const withArchivedFlag = (row: ForumTopicRow): ForumTopicRow => ({
  ...row,
  archived: Array.isArray(row.tags) && row.tags.includes(FORUM_ARCHIVED_TAG),
});

export async function loadForumTopics(
  filter: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<{ rows: ForumTopicRow[]; total: number }> {
  const q = new URLSearchParams();
  const f = filter.trim();
  if (f) q.set('filter', f);
  q.set('offset', String(Math.max(0, opts.offset ?? 0)));
  q.set('limit', String(Math.max(1, opts.limit ?? FORUM_TOPICS_PAGE_SIZE)));
  const j = await api<{ rows?: ForumTopicRow[]; total?: number }>(`/api/forum/topics?${q.toString()}`);
  return {
    rows: (Array.isArray(j.rows) ? j.rows : []).map(withArchivedFlag),
    total: typeof j.total === 'number' ? j.total : (j.rows ?? []).length,
  };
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

export async function createTopic(input: {
  title: string;
  body: string;
  tags?: string[];
  excerpt?: string;
}): Promise<ForumTopicRef> {
  const j = await api<{ ok?: boolean; topic?: ForumTopicRef }>('/api/forum/topic', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      tags: input.tags ?? [],
      excerpt: input.excerpt ?? '',
    }),
  });
  return {
    id: j.topic?.id ?? 0,
    slug: j.topic?.slug ?? '',
    tags: Array.isArray(j.topic?.tags) ? (j.topic?.tags as string[]) : [],
  };
}

export async function replyTo(
  id: number,
  body: string,
  excerpt?: string,
): Promise<{ id: number; slug: string }> {
  const j = await api<{ ok?: boolean; id?: number; slug?: string }>('/api/forum/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, body, excerpt: excerpt ?? '' }),
  });
  return { id: j.id ?? 0, slug: j.slug ?? '' };
}

export async function declareGroup(
  group: string,
  tags: string[],
  dissolve = false,
): Promise<{ name: string; tags: string[]; dissolved: boolean }> {
  const j = await api<{
    ok?: boolean;
    group?: { group?: string; tags?: string[]; dissolved?: boolean };
  }>('/api/forum/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group, tags, dissolve }),
  });
  return {
    name: j.group?.group ?? group,
    tags: Array.isArray(j.group?.tags) ? (j.group?.tags as string[]) : [],
    dissolved: j.group?.dissolved === true,
  };
}

interface ForumState {
  topics: ForumTopicRow[];
  topicsTotal: number;
  filter: string;
  filterDraft: string;
  selectedTopic: ForumTopicMeta | null;
  entries: ForumEntry[];
  entryTotal: number;
  census: ForumTagCensus | null;
  topicsError: string;
  entryError: string;
  loading: boolean;
  entriesLoading: boolean;
}

export const forum = reactive<ForumState>({
  topics: [],
  topicsTotal: 0,
  filter: '',
  filterDraft: '',
  selectedTopic: null,
  entries: [],
  entryTotal: 0,
  census: null,
  topicsError: '',
  entryError: '',
  loading: false,
  entriesLoading: false,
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
  const limit = Math.max(FORUM_TOPICS_PAGE_SIZE, forum.topics.length);
  forum.loading = true;
  try {
    const page = await loadForumTopics(forum.filter, { offset: 0, limit });
    if (seq !== topicsReq) return;
    forum.topics = page.rows;
    forum.topicsTotal = page.total;
    forum.topicsError = '';
  } catch (e) {
    if (seq !== topicsReq) return;
    forum.topics = [];
    forum.topicsTotal = 0;
    forum.topicsError = errorMessage(e);
  } finally {
    if (seq === topicsReq) forum.loading = false;
  }
}

export async function loadMoreTopics(): Promise<void> {
  if (forum.loading || forum.topics.length >= forum.topicsTotal) return;
  const seq = ++topicsReq;
  forum.loading = true;
  try {
    const page = await loadForumTopics(forum.filter, {
      offset: forum.topics.length,
      limit: FORUM_TOPICS_PAGE_SIZE,
    });
    if (seq !== topicsReq) return;
    const known = new Set(forum.topics.map((t) => t.id));
    for (const t of page.rows) if (!known.has(t.id)) forum.topics.push(t);
    forum.topicsTotal = Math.max(forum.topicsTotal, page.total);
    forum.topicsError = '';
  } catch (e) {
    if (seq !== topicsReq) return;
    forum.topicsError = errorMessage(e);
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
    forum.entryError = '';
  } catch (e) {
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    forum.entryError = errorMessage(e);
    forum.entries = [];
    forum.entryTotal = 0;
  } finally {
    if ((forum.selectedTopic?.slug ?? '') === topic.slug && seq === entriesReq) {
      forum.entriesLoading = false;
    }
  }
}

export async function selectTopic(idOrSlug: string | number): Promise<void> {
  const ref = String(idOrSlug ?? '').trim();
  forum.entryError = '';
  if (!ref) {
    forum.selectedTopic = null;
    forum.entries = [];
    forum.entryTotal = 0;
    return;
  }
  const optimistic: ForumTopicMeta = {
    id: /^\d+$/.test(ref) ? Number.parseInt(ref, 10) : 0,
    slug: ref,
    title: '',
    tags: [],
  };
  forum.selectedTopic = optimistic;
  forum.entries = [];
  forum.entryTotal = 0;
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
    forum.entryError = '';
  } catch (e) {
    if ((forum.selectedTopic?.slug ?? '') !== topic.slug || seq !== entriesReq) return;
    forum.entryError = errorMessage(e);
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

export function releaseForum(): void {
  forum.selectedTopic = null;
  forum.entries = [];
  forum.entryTotal = 0;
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
