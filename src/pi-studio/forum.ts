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

export interface ForumTopicSummary {
  topic: string;
  archived?: boolean;
  open?: number;
  confirmed?: number;
  total?: number;
  lastTs?: number | null;
}

export interface ForumEntry {
  id: number;
  topic?: string;
  parent_id?: number | null;
  kind?: string;
  title?: string;
  body?: string;
  author?: string;
  status?: string;
  ts?: number;
  grounding?: ForumGrounding | null;
  ref?: string | null;
  author_info?: ForumAuthorInfo | null;
}

export interface ForumTopicPage {
  topic: string;
  archived: boolean;
  total: number;
  offset: number;
  limit: number;
  entries: ForumEntry[];
}

export const FORUM_STATUSES = ['open', 'confirmed', 'addressed', 'wontfix'] as const;
export type ForumStatus = (typeof FORUM_STATUSES)[number];

export const FORUM_FILTERS = ['unresolved', 'all', ...FORUM_STATUSES] as const;
export type ForumFilter = (typeof FORUM_FILTERS)[number];

export const DEFAULT_FORUM_FILTER: ForumFilter = 'unresolved';

export const FORUM_PAGE_SIZE = 200;

function filterQuery(status: ForumFilter): string {
  return `status=${encodeURIComponent(status)}`;
}

export async function loadForumTopics(status: ForumFilter): Promise<ForumTopicSummary[]> {
  const j = await api<{ topics: ForumTopicSummary[] }>(`/api/forum/topics?${filterQuery(status)}`);
  return Array.isArray(j.topics) ? j.topics : [];
}

export async function loadForumTopic(
  slug: string,
  opts: { status?: ForumFilter; offset?: number; limit?: number } = {},
): Promise<ForumTopicPage> {
  const q = new URLSearchParams();
  q.set('status', opts.status ?? 'all');
  q.set('offset', String(Math.max(0, opts.offset ?? 0)));
  q.set('limit', String(Math.max(1, opts.limit ?? FORUM_PAGE_SIZE)));
  return await api<ForumTopicPage>(`/api/forum/topic/${encodeURIComponent(slug)}?${q.toString()}`);
}

export async function setForumStatus(id: number, status: ForumStatus): Promise<void> {
  await api<{ ok: boolean }>('/api/forum/status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, status }),
  });
}

export async function archiveForumTopic(topic: string): Promise<void> {
  await api<{ ok: boolean }>('/api/forum/archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic }),
  });
}

interface ForumState {
  topics: ForumTopicSummary[];
  filter: ForumFilter;
  selectedTopic: string;
  entries: ForumEntry[];
  entryTotal: number;
  archived: boolean;
  error: string;
  loading: boolean;
  entriesLoading: boolean;
  focusEntryId: number | null;
}

export const forum = reactive<ForumState>({
  topics: [],
  filter: DEFAULT_FORUM_FILTER,
  selectedTopic: '',
  entries: [],
  entryTotal: 0,
  archived: false,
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

export function setForumFilter(status: string): void {
  if (!(FORUM_FILTERS as readonly string[]).includes(status)) return;
  forum.filter = status as ForumFilter;
  void refreshTopics();
  if (forum.selectedTopic) void refreshEntries();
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
    forum.error = errorMessage(e);
  } finally {
    if (seq === topicsReq) forum.loading = false;
  }
}

let entriesReq = 0;

export async function refreshEntries(): Promise<void> {
  const slug = forum.selectedTopic;
  if (!slug) return;
  const seq = ++entriesReq;
  forum.entriesLoading = true;
  try {
    const page = await loadForumTopic(slug, {
      status: forum.filter,
      offset: 0,
      limit: Math.max(FORUM_PAGE_SIZE, forum.entries.length),
    });
    if (forum.selectedTopic !== slug || seq !== entriesReq) return;
    forum.entries = page.entries ?? [];
    forum.entryTotal = page.total ?? forum.entries.length;
    forum.archived = page.archived === true;
    forum.error = '';
  } catch (e) {
    if (forum.selectedTopic !== slug || seq !== entriesReq) return;
    forum.error = errorMessage(e);
    forum.entries = [];
    forum.entryTotal = 0;
  } finally {
    if (forum.selectedTopic === slug && seq === entriesReq) forum.entriesLoading = false;
  }
}

export async function selectTopic(slug: string): Promise<void> {
  const topic = slug.trim();
  forum.selectedTopic = topic;
  forum.entries = [];
  forum.entryTotal = 0;
  forum.archived = false;
  forum.error = '';
  forum.focusEntryId = null;
  if (!topic) return;
  await refreshEntries();
}

export async function loadMoreEntries(): Promise<void> {
  const slug = forum.selectedTopic;
  if (!slug || forum.entriesLoading) return;
  if (forum.entries.length >= forum.entryTotal) return;
  const seq = entriesReq;
  forum.entriesLoading = true;
  try {
    const page = await loadForumTopic(slug, {
      status: forum.filter,
      offset: forum.entries.length,
    });
    if (forum.selectedTopic !== slug || seq !== entriesReq) return;
    const known = new Set(forum.entries.map((e) => e.id));
    for (const e of page.entries ?? []) if (!known.has(e.id)) forum.entries.push(e);
    forum.entryTotal = page.total ?? forum.entryTotal;
    forum.error = '';
  } catch (e) {
    if (forum.selectedTopic !== slug || seq !== entriesReq) return;
    forum.error = errorMessage(e);
  } finally {
    if (forum.selectedTopic === slug && seq === entriesReq) forum.entriesLoading = false;
  }
}

export async function refreshAll(): Promise<void> {
  await refreshTopics();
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
  forum.selectedTopic = '';
  forum.entries = [];
  forum.entryTotal = 0;
  forum.archived = false;
  forum.focusEntryId = null;
  if (refreshTimer !== null) {
    window.clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

export function handleForumEvent(): void {
  scheduleRefresh();
}

let topicsRequested = false;

export function ensureTopicsLoaded(): void {
  if (topicsRequested || forum.loading) return;
  topicsRequested = true;
  window.setTimeout(() => void refreshTopics(), 0);
}
