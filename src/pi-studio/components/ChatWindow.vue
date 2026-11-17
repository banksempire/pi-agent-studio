<script setup lang="ts">
import SvgIcon from '@sf/components/SvgIcon.vue';
import { type TabStateChange, useTabResources } from '@sf/composables/tabResources';
import { useHostedTab } from '@sf/composables/useHostedTab';
import { createViewListenerBinder, hostDocOf, hostViewOf } from '@sf/lib/overlayHost';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { ActionBubble, ActionGroup, type ActionKind, actionName } from '../actionBubble';
import { dataUrlOf, processImageFile } from '../imageAttach';
import {
  attachmentsOf,
  type ChatAttachment,
  type ChatSession,
  chatScrollOf,
  clearSessionError,
  type DisplayMessage,
  enqueueMessage,
  fmtTime,
  openGroupsOf,
  type QueuedChatMessage,
  queuedMessagesOf,
  queueEditHold,
  queueEditRelease,
  removeQueuedMessage,
  reorderQueuedMessage,
  sessionErrorOf,
  setAttachments,
  setOpenGroup,
  setSessionError,
  unsetOpenGroup,
  updateQueuedMessage,
  useChatStore,
} from '../store/chat';
import ImageReview from './ImageReview.vue';
import MessageImages, { type MessageImage } from './MessageImages.vue';

const props = defineProps<{ sessionId: string }>();
const store = useChatStore();

useTabResources({
  _on_tab_open_request_resources() {
    store.acquireChatView(props.sessionId);
  },
  _on_tab_close_release_resources() {
    store.releaseChatTab(props.sessionId);
  },
  _on_tab_states_change_reload_resources(change: TabStateChange) {
    const prev = String(change.prev?.sessionId ?? '');
    const next = String(change.next?.sessionId ?? '');
    if (!next || prev === next) return;
    if (prev) store.releaseChatTab(prev);
    store.acquireChatView(next);
  },
});

const session = computed<ChatSession | undefined>(() => store.findSession(props.sessionId));
const renderMd = computed(() => store.prefs.renderMarkdown);

function noteVisit() {
  store.noteVisit(props.sessionId);
}

const open = computed(() => openGroupsOf(props.sessionId));
function toggle(id: string) {
  const el = listEl.value;
  const header = el?.querySelector<HTMLElement>(`[data-toggle-id="${CSS.escape(id)}"]`) ?? null;
  const beforeTop = header ? header.getBoundingClientRect().top : null;
  setOpenGroup(props.sessionId, id, !open.value[id]);
  void nextTick().then(() => {
    if (!el) return;
    if (header?.isConnected && beforeTop !== null) {
      const delta = header.getBoundingClientRect().top - beforeTop;
      if (delta) {
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        const target = clampScroll(max, el.scrollTop + delta);
        const s = scrollScale;
        el.scrollTop = s === null ? target : Math.round(target * s) / s;
      }
    }
    const { max, distFromTop } = posInfo(el);
    chatScrollOf(props.sessionId).sticky = distFromTop > max - STICKY_ZONE;
  });
}

const mdCache = new WeakMap<DisplayMessage, { text: string; html: string }>();
function md(m: DisplayMessage, override?: string): string {
  const text = override ?? m.text;
  const hit = mdCache.get(m);
  if (hit && hit.text === text) return hit.html;
  const html = text ? DOMPurify.sanitize(marked.parse(text) as string) : '';
  mdCache.set(m, { text, html });
  return html;
}

function summaryPreview(text: string): string {
  const t = text.trim();
  const capped = t.length > 300 ? t.slice(0, 300) : t;
  const flat = capped.replace(/\s+/g, ' ');
  return (t.length > 300 ? `${flat}…` : flat) || '…';
}
const input = computed({
  get: () => store.draftOf(props.sessionId),
  set: (v: string) => store.setDraft(props.sessionId, v),
});
const listEl = ref<HTMLElement | null>(null);
const showJumpBtn = ref(false);
const inputEl = ref<HTMLTextAreaElement | null>(null);

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

const contextDisplay = computed(() => {
  const ctx = session.value?.context;
  if (!ctx?.window) return '';
  const win = formatTokens(ctx.window);
  return ctx.percent === null ? `?/${win}` : `${ctx.percent.toFixed(1)}%/${win}`;
});
const contextTitle = computed(() => {
  const ctx = session.value?.context;
  if (!ctx?.window) return '';
  const win = formatTokens(ctx.window);
  const compacting = session.value?.compacting;
  const hint = compacting
    ? ''
    : session.value?.status === 'running'
      ? ' Session is working — click to queue the compact behind pending messages.'
      : ' Click to compact the context.';
  return ctx.percent === null
    ? `Context in use: unknown until the next response (${win} window).${hint}`
    : `${Math.round(ctx.tokens ?? 0).toLocaleString()} of ${win} tokens (${ctx.percent.toFixed(1)}%).${hint}`;
});
const contextClass = computed(() => {
  const p = session.value?.context?.percent;
  if (p === null || p === undefined) return '';
  return p > 90 ? 'chat-context--error' : p > 70 ? 'chat-context--warn' : '';
});

const reloadingContext = ref(false);
const reloadedFlash = ref(false);
let reloadedFlashTimer: ReturnType<typeof setTimeout> | null = null;
const reloadTitle = computed(() => {
  const s = session.value;
  if (s?.status === 'running' || s?.compacting) {
    return 'Reload context files (AGENTS.md, skills, prompts) — available when the session is idle';
  }
  return 'Reload context files (AGENTS.md, skills, prompts) into this session';
});

async function reloadContextFiles() {
  const s = session.value;
  if (!s || reloadingContext.value || s.status === 'running' || s.compacting) return;
  store.clearSessionError(props.sessionId);
  reloadingContext.value = true;
  try {
    if (await store.reloadContext(props.sessionId)) {
      reloadedFlash.value = true;
      if (reloadedFlashTimer) clearTimeout(reloadedFlashTimer);
      reloadedFlashTimer = setTimeout(() => {
        reloadedFlash.value = false;
      }, 1600);
    }
  } finally {
    reloadingContext.value = false;
  }
}

function sticky() {
  return chatScrollOf(props.sessionId).sticky;
}
function setSticky(v: boolean) {
  chatScrollOf(props.sessionId).sticky = v;
}

function scrollToBottom() {
  const el = listEl.value;
  if (!el) return;
  const { max } = posInfo(el);
  scrollBias = 0;
  el.scrollTop = zeroIsBottom ? 0 : max;
  showJumpBtn.value = false;
}

let zeroIsBottom: boolean | null = null;
function detectScrollConvention(): boolean {
  if (zeroIsBottom !== null) return zeroIsBottom;
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:absolute;visibility:hidden;display:flex;flex-direction:column-reverse;overflow:auto;height:10px';
  const child = document.createElement('div');
  child.style.height = '100px';
  probe.appendChild(child);
  document.body.appendChild(probe);
  const pMax = probe.scrollHeight - probe.clientHeight;
  const pSt = probe.scrollTop;
  probe.remove();
  zeroIsBottom = pMax <= 0 ? true : Math.abs(pSt) < pMax / 2;
  return zeroIsBottom;
}

const LOAD_OLDER_ZONE = 80;
const STICKY_ZONE = 48;

function posInfo(el: HTMLElement) {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const st = el.scrollTop;
  return { max, st, distFromTop: detectScrollConvention() ? st + max : st };
}

function clampScroll(max: number, v: number): number {
  return zeroIsBottom ? Math.max(-max, Math.min(0, v)) : Math.max(0, Math.min(max, v));
}

let scrollAnchor: { sid: string; row: HTMLElement; top: number } | null = null;
let scrollBias = 0;
let scrollScale: number | null = null;
let scrollScaleTried = false;

function detectScrollScale(el: HTMLElement): number | null {
  const base = el.scrollTop;
  const p1 = base + 3.63;
  const p2 = base + 1.27;
  el.scrollTop = p1;
  const l1 = el.scrollTop;
  el.scrollTop = p2;
  const l2 = el.scrollTop;
  el.scrollTop = base;
  if (el.scrollTop !== base) return null;
  const dpr = window.devicePixelRatio || 1;
  const candidates = [dpr, 1, 0.9, 1.1, 1.25, 4 / 3, 1.5, 1.75, 2, 2.25, 2.5, 0.75, 0.8];
  let best: number | null = null;
  let bestErr = Infinity;
  for (const c of candidates) {
    const err = Math.abs(Math.round(p1 * c) / c - l1) + Math.abs(Math.round(p2 * c) / c - l2);
    if (err < bestErr) {
      bestErr = err;
      best = c;
    }
  }
  return bestErr <= 0.05 ? best : null;
}

function captureAnchor() {
  scrollAnchor = null;
  const el = listEl.value;
  if (!el) return;
  const elTop = el.getBoundingClientRect().top;
  let rows = el.querySelectorAll<HTMLElement>('.chat-group');
  if (rows.length === 0) rows = el.querySelectorAll<HTMLElement>('.chat-load-older');
  for (const row of rows) {
    const r = row.getBoundingClientRect();
    if (r.bottom > elTop + 1) {
      scrollAnchor = { sid: props.sessionId, row, top: r.top - elTop };
      return;
    }
  }
}

function applyAnchor() {
  const a = scrollAnchor;
  scrollAnchor = null;
  const el = listEl.value;
  if (!el || !a || a.sid !== props.sessionId || !a.row.isConnected) {
    scrollBias = 0;
    return;
  }
  const { max, distFromTop } = posInfo(el);
  if (distFromTop > max - STICKY_ZONE) {
    scrollBias = 0;
    return;
  }
  const delta = a.row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top + scrollBias;
  scrollBias = 0;
  if (!delta) return;
  const target = clampScroll(max, el.scrollTop + delta);
  if (scrollScale === null && !scrollScaleTried && el.scrollHeight > el.clientHeight) {
    scrollScaleTried = true;
    scrollScale = detectScrollScale(el);
  }
  const s = scrollScale;
  el.scrollTop = s === null ? target : Math.round(target * s) / s;
  scrollBias = target - el.scrollTop;
}

let sepJumpAt = 0;

let touchDownCount = 0;
let gestureScrolled = false;

function maybeLoadOlder() {
  const el = listEl.value;
  if (!el) return;
  if (posInfo(el).distFromTop < LOAD_OLDER_ZONE && performance.now() - sepJumpAt > 250) {
    void loadOlder();
  }
}

function onTouchStart() {
  touchDownCount += 1;
  gestureScrolled = false;
}

function onTouchEnd() {
  touchDownCount = Math.max(0, touchDownCount - 1);
  if (gestureScrolled) maybeLoadOlder();
}

function onScroll() {
  const el = listEl.value;
  if (!el) return;
  if (suppressScrollMemo) return;
  if (touchDownCount > 0) gestureScrolled = true;
  const st = chatScrollOf(props.sessionId);
  const { max, st: stv, distFromTop } = posInfo(el);
  st.sticky = distFromTop > max - STICKY_ZONE;
  showJumpBtn.value = !st.sticky;
  st.top = stv;
  if (touchDownCount === 0) maybeLoadOlder();
}

async function loadOlder() {
  const s = session.value;
  if (!s || s.loadingOlder || !s.hasMoreOlder) return;
  const sid = props.sessionId;
  const page = await store.loadOlder(s.id);
  if (!page) return;
  store.commitOlderPage(sid, page);
}

const keepBottom = () => {
  if (!viewActive) return;
  if (sticky()) {
    nextTick(scrollToBottom);
    return;
  }
  captureAnchor();
  nextTick(applyAnchor);
};
watch(() => {
  const s = session.value;
  if (!s) return '';
  const last = s.messages[s.messages.length - 1];
  const tcs = last?.toolCalls;
  const tcKey = tcs?.length
    ? tcs
        .map(
          (t) =>
            `${t.id}:${t.name}:${(t.args ?? '').length}:${(t.result ?? '').length}:${(t.partial ?? '').length}${t.isError ? ':e' : ''}`,
        )
        .join('|')
    : '';
  const key = last
    ? `${s.messages.length}:${last.id}:${last.text.length}:${(last.thinking ?? '').length}:${tcKey}:${last.error ?? ''}`
    : `${s.messages.length}:`;
  return key + (s.compacting ? ':c' : '');
}, keepBottom);

const lastMessage = computed<DisplayMessage | undefined>(() => {
  const msgs = session.value?.messages ?? [];
  return msgs[msgs.length - 1];
});

const streaming = computed(
  () => session.value?.status === 'running' && lastMessage.value?.role === 'assistant',
);

const ROLE_LABELS: Record<string, string> = {
  user: 'You',
  assistant: 'pi',
  summary: 'summary',
  bash: 'bash',
  system: 'system',
};
function roleLabel(m: DisplayMessage): string {
  return ROLE_LABELS[m.role] ?? 'custom';
}

export type AgentPart =
  | { kind: 'group'; group: ActionGroup }
  | { kind: 'reply'; msg: DisplayMessage; text?: string; pid: string };

export type ChatItem =
  | { kind: 'user' | 'system' | 'summary' | 'custom'; msg: DisplayMessage }
  | { kind: 'agent'; header: TurnHeader | null; parts: AgentPart[] };

export interface TurnHeader {
  provider?: string | null;
  model?: string | null;
  thinkingLevel?: string | null;
}

interface PendingMove {
  kind: ActionKind;
  name: string;
  thinking?: string;
  args?: string;
  result?: string;
  isError?: boolean;
  partial?: string;
  text?: string;
}

type AssistantSegment = { kind: 'text'; text: string } | { kind: 'group'; moves: PendingMove[] };

function assistantSegments(m: DisplayMessage): AssistantSegment[] {
  const segs: AssistantSegment[] = [];
  if (m.blocks?.length) {
    for (const blk of m.blocks) {
      if (blk.t === 'text') {
        const last = segs[segs.length - 1];
        if (last?.kind === 'text') last.text = `${last.text}\n${blk.text}`;
        else segs.push({ kind: 'text', text: blk.text });
        continue;
      }
      let mv: PendingMove | null = null;
      if (blk.t === 'think') {
        mv = { kind: 'thinking', name: 'Thinking', thinking: m.thinkings?.[blk.i] ?? '' };
      } else {
        const tc = m.toolCalls?.[blk.i];
        if (tc) {
          mv = {
            kind: 'tool',
            name: tc.name,
            args: tc.args,
            result: tc.result,
            isError: tc.isError,
            partial: tc.partial,
          };
        }
      }
      if (!mv) continue;
      const last = segs[segs.length - 1];
      if (last?.kind === 'group') last.moves.push(mv);
      else segs.push({ kind: 'group', moves: [mv] });
    }
    return segs;
  }
  const moves: PendingMove[] = [];
  if (m.thinking) moves.push({ kind: 'thinking', name: 'Thinking', thinking: m.thinking });
  for (const tc of m.toolCalls ?? []) {
    moves.push({
      kind: 'tool',
      name: tc.name,
      args: tc.args,
      result: tc.result,
      isError: tc.isError,
      partial: tc.partial,
    });
  }
  if (moves.length) segs.push({ kind: 'group', moves });
  if (m.text.trim()) segs.push({ kind: 'text', text: m.text });
  return segs;
}

function groupDoneLabel(g: ActionGroup): string {
  const n = g.bubbles.length;
  if (n === 1 && g.bubbles[0].kind === 'compaction' && g.bubbles[0].status === 'fail') {
    return 'Compaction failed';
  }
  return `${n} action${n === 1 ? '' : 's'} done`;
}

function subClass(b: ActionBubble): string {
  if (b.status === 'fail') return 'chat-ab-sub--fail';
  if ((b.kind === 'tool' || b.kind === 'compaction') && b.status === 'ok') return 'chat-ab-sub--ok';
  return '';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtMsgTime(ts: number): string {
  const d = new Date(ts);
  const hhmm = fmtTime(ts);
  return d.toDateString() === new Date().toDateString()
    ? hhmm
    : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hhmm}`;
}

function ensureHeader(header: TurnHeader, m: DisplayMessage) {
  if (!header.provider && m.provider) header.provider = m.provider;
  if (!header.model && m.model) header.model = m.model;
  if (!header.thinkingLevel && m.thinkingLevel) header.thinkingLevel = m.thinkingLevel;
}

function agentSepLabel(h: TurnHeader): string {
  const id = [h.provider, h.model, h.thinkingLevel && h.thinkingLevel !== 'off' ? h.thinkingLevel : '']
    .filter(Boolean)
    .join('/');
  return `pi · ${id}`;
}

function userSepLabel(m: DisplayMessage): string {
  return `User · ${fmtMsgTime(m.ts)}`;
}

function sepLabel(item: ChatItem): string {
  if (item.kind === 'user') return userSepLabel(item.msg);
  if (item.kind === 'agent' && item.header) return agentSepLabel(item.header);
  return '';
}

function rowKey(item: ChatItem): string {
  if (item.kind === 'agent') {
    const first = item.parts[0];
    return first.kind === 'group' ? first.group.id : first.msg.id;
  }
  return item.msg.id;
}

function isAgentSep(sep: HTMLElement): boolean {
  return sep.nextElementSibling?.classList.contains('chat-msg--agent') === true;
}

function jumpToSep(e: MouseEvent) {
  const el = listEl.value;
  let sep = e.currentTarget as HTMLElement;
  if (!el || !sep) return;
  if (isAgentSep(sep)) {
    let g = sep.parentElement?.previousElementSibling ?? null;
    while (g) {
      const s = g.firstElementChild;
      if (
        g.classList.contains('chat-group') &&
        s instanceof HTMLElement &&
        s.classList.contains('chat-sep') &&
        !isAgentSep(s)
      ) {
        sep = s;
        break;
      }
      g = g.previousElementSibling;
    }
  }
  const row = sep.nextElementSibling as HTMLElement | null;
  if (!row) return;
  const { max } = posInfo(el);
  const padTop = parseFloat(getComputedStyle(el).paddingTop) || 0;
  const target =
    el.scrollTop +
    (row.getBoundingClientRect().top - el.getBoundingClientRect().top) -
    padTop -
    sep.offsetHeight;
  el.scrollTop = clampScroll(max, target);
  sepJumpAt = performance.now();
}

function fmtSec(ms: number): string {
  if (ms <= 0) return '';
  const s = ms / 1000;
  if (s < 1) return '<1s';
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return r > 0 ? `${m}m ${r}s` : `${m}m`;
}

const items = computed<ChatItem[]>(() => {
  const msgs = session.value?.messages ?? [];
  const n = msgs.length;
  const out: ChatItem[] = [];
  const work: { src: number; mv: PendingMove }[] = [];
  let workId = '';
  let workSeq = 0;
  let workSeqMsg = '';
  const parts: AgentPart[] = [];
  let header: TurnHeader = {};

  const endTurn = () => {
    if (parts.length) {
      out.push({ kind: 'agent', header, parts: [...parts] });
      parts.length = 0;
      header = {};
    }
  };

  const flush = (endTs: number | null, wip: boolean) => {
    if (work.length === 0) return;
    const startTs = msgs[work[0].src].ts;
    const end = endTs ?? msgs[work[work.length - 1].src].ts;
    const group = new ActionGroup(workId, startTs);
    group.durMs = Math.max(0, end - startTs);
    work.forEach(({ src, mv }, wi) => {
      const b = new ActionBubble(mv.kind, `${workId}:${wi}`, mv.name, msgs[src].ts);
      b.durMs = Math.max(0, (msgs[src + 1]?.ts ?? end) - msgs[src].ts);
      if (mv.kind === 'thinking') {
        b.detail = mv.thinking ?? '';
        b.status = 'ok';
      } else if (mv.kind === 'bash') {
        b.detail = mv.text ?? '';
        b.status = mv.text ? 'ok' : 'pending';
      } else {
        b.args = mv.args;
        b.detail = mv.result ?? mv.partial ?? '';
        b.isError = !!mv.isError;
        b.status = mv.isError ? 'fail' : mv.result !== undefined ? 'ok' : 'pending';
      }
      group.bubbles.push(b);
    });
    const pendingTool = group.bubbles.find((b) => b.kind === 'tool' && b.status === 'pending');
    const lastBubble = group.bubbles[group.bubbles.length - 1];
    group.wip = !!pendingTool || !!wip;
    const liveIdx = pendingTool
      ? group.bubbles.indexOf(pendingTool)
      : group.wip && lastBubble?.kind === 'thinking'
        ? group.bubbles.length - 1
        : -1;
    group.bubbles.forEach((b, bi) => {
      b.live = bi === liveIdx;
      if (b.kind === 'thinking' && b.live) b.status = 'pending';
    });
    parts.push({ kind: 'group', group });
    work.length = 0;
    workId = '';
  };

  const addMove = (
    src: number,
    msgId: string,
    kind: ActionKind,
    mv: Omit<PendingMove, 'kind' | 'name'> & { name?: string },
  ) => {
    if (!workId) {
      if (workSeqMsg !== msgId) {
        workSeqMsg = msgId;
        workSeq = 0;
      }
      workId = workSeq === 0 ? `work-${msgId}` : `work-${msgId}#${workSeq}`;
      workSeq++;
    }
    ensureHeader(header, msgs[src]);
    work.push({ src, mv: { ...mv, kind, name: actionName(kind, mv.name) } });
  };

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'user' || m.role === 'system' || m.role === 'summary') {
      flush(m.ts, false);
      endTurn();
      out.push({ kind: m.role, msg: m });
      continue;
    }
    if (m.role === 'bash') {
      addMove(i, m.id, 'bash', { text: m.text });
      continue;
    }
    if (m.role === 'assistant') {
      let added = false;
      const endTs = msgs[i + 1]?.ts ?? m.ts;
      const hasReplyFlag = !!(m.error || m.stopReason === 'error' || m.stopReason === 'aborted');
      let replied = false;
      const segs = assistantSegments(m);
      for (let si = 0; si < segs.length; si++) {
        const seg = segs[si];
        if (seg.kind === 'group') {
          for (const mv of seg.moves) {
            addMove(i, m.id, mv.kind, mv);
            added = true;
          }
          const nextText = segs.slice(si + 1).find((x) => x.kind === 'text' && x.text.trim());
          if (nextText) flush(endTs, false);
        } else if (seg.text.trim()) {
          flush(added ? endTs : m.ts, false);
          ensureHeader(header, m);
          parts.push({ kind: 'reply', msg: m, text: seg.text, pid: `${m.id}:${si}` });
          replied = true;
        }
      }
      if (!replied && hasReplyFlag) {
        flush(added ? endTs : m.ts, false);
        ensureHeader(header, m);
        parts.push({ kind: 'reply', msg: m, pid: `${m.id}:e` });
      }
      continue;
    }
    flush(m.ts, false);
    endTurn();
    out.push({ kind: 'custom', msg: m });
  }
  flush(null, session.value?.status === 'running');
  endTurn();

  const s = session.value;
  if (s && (s.compacting || s.compactResult === 'failed')) {
    const started = s.compactStartedAt || Date.now();
    const group = new ActionGroup('compact', started);
    const b = new ActionBubble('compaction', 'compact:0', 'Compaction', started);
    if (s.compacting) {
      group.wip = true;
      b.live = true;
      b.status = 'pending';
    } else {
      b.status = 'fail';
      b.isError = true;
      b.durMs = Math.max(0, (s.compactEndedAt || started) - started);
      b.detail = s.compactError || '';
    }
    group.bubbles.push(b);
    out.push({ kind: 'agent', header: null, parts: [{ kind: 'group', group }] });
  }
  return out;
});

const now = ref(Date.now());
const dots = ref(1);
let nowTimer: number | null = null;
watch(
  () => {
    const last = items.value[items.value.length - 1];
    return last?.kind === 'agent' && last.parts.some((p) => p.kind === 'group' && p.group.wip);
  },
  (active) => {
    if (active && nowTimer === null) {
      nowTimer = window.setInterval(() => {
        now.value = Date.now();
        dots.value = (dots.value % 3) + 1;
      }, 300);
    } else if (!active && nowTimer !== null) {
      window.clearInterval(nowTimer);
      nowTimer = null;
    }
  },
  { immediate: true },
);

function resetCompactOpen() {
  unsetOpenGroup(props.sessionId, 'compact');
  unsetOpenGroup(props.sessionId, 'compact:0');
}
watch(
  () => session.value?.compactResult,
  (res) => {
    if (!res) return;
    if (res === 'done') {
      if (session.value) session.value.compactResult = null;
      resetCompactOpen();
    } else {
      const sid = props.sessionId;
      flash.value = { ...flash.value, compact: 'fail' };
      setOpenGroup(sid, 'compact', true);
      setOpenGroup(sid, 'compact:0', true);
      window.setTimeout(() => {
        if (props.sessionId !== sid) return;
        const next = { ...flash.value };
        delete next.compact;
        flash.value = next;
        if (session.value?.compactResult === 'failed') {
          session.value.compactResult = null;
          resetCompactOpen();
        }
      }, 1500);
    }
  },
);

const flash = ref<Record<string, 'ok' | 'fail'>>({});
const prevGroupWip = new Map<string, boolean>();
watch(items, (list) => {
  for (const item of list) {
    if (item.kind !== 'agent') continue;
    for (const part of item.parts) {
      if (part.kind !== 'group') continue;
      const g = part.group;
      const prev = prevGroupWip.get(g.id);
      if (prev === true && !g.wip) {
        const kind = g.bubbles.some((b) => b.status === 'fail') ? 'fail' : 'ok';
        const gid = g.id;
        const sid = props.sessionId;
        flash.value = { ...flash.value, [gid]: kind };
        window.setTimeout(() => {
          if (props.sessionId !== sid) return;
          if (flash.value[gid]) {
            const next = { ...flash.value };
            delete next[gid];
            flash.value = next;
          }
        }, 1400);
      }
      prevGroupWip.set(g.id, g.wip);
    }
  }
});

const review = ref<{ images: MessageImage[]; start: number } | null>(null);

const composerBlock = computed(() => {
  if (!session.value) return 'Session not found — this window can no longer send messages.';
  return '';
});

const windowError = computed(() => {
  const own = sessionErrorOf(props.sessionId);
  if (own) return own;
  return store.activeChatId === props.sessionId ? store.lastError : '';
});
function dismissError() {
  clearSessionError(props.sessionId);
  if (store.activeChatId === props.sessionId) store.clearLastError();
}
function openReview(images: MessageImage[], start: number) {
  review.value = { images, start };
}

function compactContext() {
  const s = session.value;
  if (!s || s.compacting) return;
  store.clearSessionError(props.sessionId);
  if (s.status === 'running') void store.enqueueCompact(props.sessionId);
  else void store.compactSession(props.sessionId);
  pinToBottom();
}

const MOBILE_INPUT_MAX_PX = 120;
const isMobile = ref(window.innerWidth < 500);
const hostedTab = useHostedTab();

function autoGrowInput() {
  const el = inputEl.value;
  if (!el?.isConnected) return;
  if (hostedTab && !hostedTab.visible.value) return;
  el.style.height = 'auto';
  const borders = el.offsetHeight - el.clientHeight;
  const contentH = el.scrollHeight + borders;
  if (el.offsetHeight === 0) return;
  const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
  const minH = fs * MIN_INPUT_EM;
  const maxH = isMobile.value ? MOBILE_INPUT_MAX_PX : fs * MAX_INPUT_EM;
  const storedH = !isMobile.value && manualHeight.value !== null ? manualHeight.value : null;
  const baseH = storedH !== null ? Math.min(maxH, Math.max(minH, storedH)) : 0;
  const h = Math.min(Math.max(contentH, baseH), maxH);
  el.style.height = `${h}px`;
  el.style.overflowY = contentH > h ? 'auto' : 'hidden';
}

function onViewportResize() {
  isMobile.value = (hostedTab?.view.value ?? window).innerWidth < 500;
  autoGrowInput();
}

watch(input, () => nextTick(autoGrowInput));

function send(viaKeyboard = false) {
  const text = input.value.trim();
  const imgs = attachments.value.map((a) => ({ data: a.data, mimeType: a.mimeType }));
  if ((!text && !imgs.length) || !session.value) return;
  store.clearSessionError(props.sessionId);
  void store.sendMessage(props.sessionId, text, { images: imgs });
  input.value = '';
  attachments.value = [];
  pinToBottom();
  if (viaKeyboard) inputEl.value?.focus();
}

const queue = computed(() => queuedMessagesOf(props.sessionId));

async function queueMessage(viaKeyboard = false) {
  if (actionMode.value !== 'queue') return;
  const text = input.value.trim();
  const imgs = attachments.value.map((a) => ({ data: a.data, mimeType: a.mimeType }));
  if (!text && !imgs.length) return;
  const ok = await enqueueMessage(props.sessionId, text, imgs);
  if (!ok) {
    input.value = text;
    setAttachments(
      props.sessionId,
      imgs.map((im) => ({ ...im, url: dataUrlOf(im) })),
    );
    return;
  }
  input.value = '';
  attachments.value = [];
  store.noteChatInteraction(props.sessionId);
  if (viaKeyboard) inputEl.value?.focus();
}

const queueReview = ref<QueuedChatMessage | null>(null);

function openQueueReview(q: QueuedChatMessage) {
  if (!q.images?.length) return;
  queueReview.value = q;
}

function queueBoxTitle(q: QueuedChatMessage): string {
  if (q.kind === 'compact') return 'Compact the context — runs when the session finishes';
  if (q.kind === 'model') return 'Model change — applies when the session finishes';
  const n = q.images?.length ?? 0;
  if (!n) return q.text;
  return `${q.text || 'Image'} · ${n} image${n === 1 ? '' : 's'} — click to view`;
}

function queueLabel(q: QueuedChatMessage): string {
  if (q.kind === 'compact') return 'Compact context';
  if (q.kind === 'model') return `Model: ${q.model ?? '?'} · ${q.thinking ?? '?'}`;
  return q.text;
}

const editingQueue = ref<QueuedChatMessage | null>(null);
const editingText = ref('');
const queueEditEl = ref<HTMLTextAreaElement | null>(null);

function editQueued(q: QueuedChatMessage) {
  editingQueue.value = q;
  editingText.value = q.text;
  queueEditHold(props.sessionId);
  void nextTick().then(() => {
    queueEditEl.value?.focus();
    queueEditEl.value?.select();
  });
}

function closeQueueEdit() {
  if (editingQueue.value) queueEditRelease(props.sessionId);
  editingQueue.value = null;
  editingText.value = '';
}

function saveQueueEdit() {
  const q = editingQueue.value;
  if (!q || !editingText.value.trim()) return;
  void updateQueuedMessage(props.sessionId, q.id, editingText.value);
  closeQueueEdit();
}

function onQueueEditKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeQueueEdit();
  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    saveQueueEdit();
  }
}

const queueDragId = ref<number | null>(null);
const queueOverId = ref<number | null>(null);

function onQueueDragStart(q: QueuedChatMessage, e: DragEvent) {
  queueDragId.value = q.id;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', queueLabel(q));
  }
}

function onQueueDragOver(q: QueuedChatMessage) {
  if (queueDragId.value === null || queueDragId.value === q.id) return;
  queueOverId.value = q.id;
}

function onQueueDrop(q: QueuedChatMessage) {
  const from = queue.value.findIndex((m) => m.id === queueDragId.value);
  const to = queue.value.findIndex((m) => m.id === q.id);
  if (from >= 0 && to >= 0 && from !== to) {
    const order = queue.value.map((m) => m.id);
    order.splice(to, 0, order.splice(from, 1)[0]);
    void reorderQueuedMessage(props.sessionId, order);
  }
  queueDragId.value = null;
  queueOverId.value = null;
}

function onQueueDragEnd() {
  queueDragId.value = null;
  queueOverId.value = null;
}

watch(
  () => queue.value.map((m) => m.id).join('|'),
  () => {
    const ids = new Set(queue.value.map((m) => m.id));
    if (editingQueue.value && !ids.has(editingQueue.value.id)) closeQueueEdit();
    if (queueReview.value && !ids.has(queueReview.value.id)) queueReview.value = null;
  },
);

const attachments = computed({
  get: () => attachmentsOf(props.sessionId),
  set: (v: ChatAttachment[]) => setAttachments(props.sessionId, v),
});
const fileInput = ref<HTMLInputElement | null>(null);

const running = computed(() => session.value?.status === 'running');
const compacting = computed(() => !!session.value?.compacting);
const hasContent = computed(() => !!input.value.trim() || attachments.value.length > 0);
const lastFailed = computed(() => {
  const msgs = session.value?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role !== 'assistant') continue;
    return msgs[i].stopReason === 'error';
  }
  return false;
});
const actionMode = computed(() => {
  if (running.value) return hasContent.value ? 'queue' : 'stop';
  if (hasContent.value) return compacting.value ? 'queue' : 'send';
  return lastFailed.value ? 'retry' : 'send';
});

function stopGeneration() {
  void store.stopSession(props.sessionId);
}

function retryGeneration() {
  store.clearSessionError(props.sessionId);
  void store.retrySession(props.sessionId);
  pinToBottom();
}

function pickImages() {
  fileInput.value?.click();
}

async function attachFiles(files: File[]) {
  if (!files.length) return;
  store.noteChatInteraction(props.sessionId);
  for (const f of files) {
    if (attachments.value.length >= 4) {
      setSessionError(props.sessionId, 'At most 4 images per message.');
      return;
    }
    try {
      const im = await processImageFile(f);
      attachments.value.push({ ...im, url: dataUrlOf(im) });
    } catch (err) {
      setSessionError(
        props.sessionId,
        `Could not attach ${f.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

async function onFilesChosen(e: Event) {
  const el = e.target as HTMLInputElement | null;
  const files = el?.files ? Array.from(el.files) : [];
  if (el) el.value = '';
  await attachFiles(files);
}

function pastedImageFiles(dt: DataTransfer | null): File[] {
  const items = dt?.items;
  if (!items) return [];
  const out: File[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const f = item.getAsFile();
    if (f) out.push(f);
  }
  return out;
}

function onPaste(e: ClipboardEvent) {
  const files = pastedImageFiles(e.clipboardData);
  if (!files.length) return;
  e.preventDefault();
  void attachFiles(files);
}

function removeAttachment(i: number) {
  attachments.value.splice(i, 1);
  store.noteChatInteraction(props.sessionId);
}

let shiftDown = false;
let lastShiftDown = 0;
const SHIFT_TRUST_WINDOW = 3000;

function onWindowShiftKey(e: KeyboardEvent) {
  if (e.key !== 'Shift') return;
  if (e.type === 'keydown') {
    shiftDown = true;
    lastShiftDown = performance.now();
  } else {
    shiftDown = false;
  }
}

const hostViewBinding = createViewListenerBinder(
  (view) => {
    view.addEventListener('resize', onViewportResize);
    view.addEventListener('keydown', onWindowShiftKey, true);
    view.addEventListener('keyup', onWindowShiftKey, true);
  },
  (view) => {
    view.removeEventListener('resize', onViewportResize);
    view.removeEventListener('keydown', onWindowShiftKey, true);
    view.removeEventListener('keyup', onWindowShiftKey, true);
  },
);

watch(
  () => hostedTab?.view.value ?? window,
  () => hostViewBinding.sync(inputEl.value),
  { flush: 'post' },
);

function onKeydown(e: KeyboardEvent) {
  const realShift = e.shiftKey && (shiftDown || performance.now() - lastShiftDown < SHIFT_TRUST_WINDOW);
  const sendPressed =
    e.key === 'Enter' && !e.isComposing && (store.prefs.sendKey === 'enter' ? !realShift : realShift);
  if (sendPressed) {
    e.preventDefault();
    if (actionMode.value === 'queue') queueMessage(true);
    else send(true);
  }
}

function onComposerInput() {
  store.noteChatInteraction(props.sessionId);
}

function pinToBottom() {
  setSticky(true);
  nextTick(scrollToBottom);
}

function scrollToBottomNow() {
  setSticky(true);
  scrollToBottom();
}

const manualHeight = computed({
  get: () => store.windowUiOf(props.sessionId)?.composerHeight ?? null,
  set: (v: number | null) => store.setComposerHeight(props.sessionId, v),
});
const MIN_INPUT_EM = 1.4 + 2 * 0.44 + 2 / 16;
const MAX_INPUT_EM = 320 / 16;

watch(manualHeight, () => nextTick(autoGrowInput));

let resizeCleanup: (() => void) | null = null;

function startResize(e: MouseEvent) {
  if (isMobile.value) return;
  e.preventDefault();
  const view = hostViewOf(inputEl.value);
  const doc = hostDocOf(inputEl.value);
  const startY = e.clientY;
  const el = inputEl.value;
  const fs = parseFloat(el ? getComputedStyle(el).fontSize : '') || 16;
  const minH = fs * MIN_INPUT_EM;
  const maxH = fs * MAX_INPUT_EM;
  const startH = Math.min(maxH, Math.max(minH, manualHeight.value ?? inputEl.value?.offsetHeight ?? 80));
  const onMove = (ev: MouseEvent) => {
    manualHeight.value = Math.min(maxH, Math.max(minH, startH + (startY - ev.clientY)));
  };
  const onUp = () => {
    view.removeEventListener('mousemove', onMove);
    view.removeEventListener('mouseup', onUp);
    doc.body.style.cursor = '';
    doc.body.style.userSelect = '';
    resizeCleanup = null;
  };
  resizeCleanup = onUp;
  doc.body.style.cursor = 'row-resize';
  doc.body.style.userSelect = 'none';
  view.addEventListener('mousemove', onMove);
  view.addEventListener('mouseup', onUp);
}

function resetResize() {
  manualHeight.value = null;
}

onMounted(() => {
  now.value = Date.now();
  const el = listEl.value;
  const st = chatScrollOf(props.sessionId);
  if (st.sticky) {
    scrollToBottom();
  } else if (el && el.scrollHeight > el.clientHeight) {
    void nextTick().then(() => restoreScroll(props.sessionId));
  }
  el?.addEventListener('touchstart', onTouchStart);
  el?.addEventListener('touchend', onTouchEnd);
  el?.addEventListener('touchcancel', onTouchEnd);
  nextTick(onViewportResize);
  hostViewBinding.sync(inputEl.value);
  if (el) {
    let firstObs = true;
    listObserver = new ResizeObserver(() => {
      if (firstObs) {
        firstObs = false;
        return;
      }
      if (!viewActive) return;
      if (sticky()) scrollToBottom();
    });
    listObserver.observe(el);
  }
});

let suppressScrollMemo = false;
let viewActive = true;

function onTabShown() {
  suppressScrollMemo = true;
  restoreScroll(props.sessionId);
  void nextTick().then(() => {
    autoGrowInput();
    void nextTick().then(() => {
      suppressScrollMemo = false;
    });
  });
  viewActive = true;
}

if (hostedTab) {
  onMounted(() => {
    if (hostedTab.visible.value) onTabShown();
  });
  watch(hostedTab.visible, (visible) => {
    if (visible) onTabShown();
    else viewActive = false;
  });
}

onUnmounted(() => {
  const el = listEl.value;
  if (el) captureScroll(el, chatScrollOf(props.sessionId));
  closeQueueEdit();
  hostViewBinding.release();
  el?.removeEventListener('touchstart', onTouchStart);
  el?.removeEventListener('touchend', onTouchEnd);
  el?.removeEventListener('touchcancel', onTouchEnd);
  resizeCleanup?.();
  listObserver?.disconnect();
  if (reloadedFlashTimer) clearTimeout(reloadedFlashTimer);
});

let listObserver: ResizeObserver | null = null;

function captureScroll(el: HTMLElement, mem: ReturnType<typeof chatScrollOf>) {
  const { max, st, distFromTop } = posInfo(el);
  mem.top = st;
  mem.sticky = distFromTop > max - STICKY_ZONE;
  showJumpBtn.value = !mem.sticky;
}

function restoreScroll(sessionId: string) {
  void nextTick().then(() => {
    const el = listEl.value;
    if (!el || props.sessionId !== sessionId) return;
    const st = chatScrollOf(sessionId);
    const { max } = posInfo(el);
    if (st.sticky) {
      scrollToBottom();
    } else {
      el.scrollTop = clampScroll(max, st.top);
      captureScroll(el, st);
    }
  });
}

watch(
  () => props.sessionId,
  (newId, oldId) => {
    const el = listEl.value;
    scrollBias = 0;
    if (el && oldId) {
      captureScroll(el, chatScrollOf(oldId));
    }
    if (newId) {
      review.value = null;
      queueReview.value = null;
      flash.value = {};
      prevGroupWip.clear();
      closeQueueEdit();
      restoreScroll(newId);
    }
  },
);
</script>

<template>
  <div
    class="chat-window"
    @pointerdown="noteVisit"
    @wheel.passive="noteVisit"
    @keydown="noteVisit"
  >
    <div class="chat-msg-area">
      <div ref="listEl" class="chat-messages" @scroll="onScroll">
      <div class="chat-flow">
        <div v-if="!session" class="chat-empty">Session not found.</div>
        <div v-else-if="session.messages.length === 0" class="chat-empty">No messages yet — say hello.</div>
        <template v-else>
        <div
          class="chat-load-older"
          :class="{
            'chat-load-older--loading': session.loadingOlder,
            'chat-load-older--done': !session.hasMoreOlder && !session.loadingOlder,
          }"
          @click="session.hasMoreOlder && !session.loadingOlder && loadOlder()"
        >
          <span class="chat-load-older-icon">
            <SvgIcon v-if="!session.loadingOlder && session.hasMoreOlder" name="↑" />
            <span v-else-if="session.loadingOlder" class="chat-load-older-spinner" />
            <span v-else class="chat-load-older-dot" />
          </span>
          <span v-if="session.loadingOlder">older messages…</span>
          <span v-else-if="session.hasMoreOlder">older messages</span>
          <span v-else>beginning of conversation</span>
        </div>
        <div v-for="item in items" :key="rowKey(item)" class="chat-group">
          <div
            v-if="item.kind === 'user' || (item.kind === 'agent' && item.header)"
            class="chat-sep"
            :title="item.kind === 'user' ? 'Jump to the start of this message' : 'Jump to the user message above'"
            @click="jumpToSep"
          >
            <span class="chat-sep-line" /><span class="chat-sep-text">{{ sepLabel(item) }}</span><span class="chat-sep-line" />
          </div>
          <div
            class="chat-msg"
            :data-msg-id="rowKey(item)"
            :class="[
              item.kind === 'user' ? '' : 'chat-msg--' + item.kind,
              { 'chat-msg--error': item.kind === 'system' && item.msg.isError },
            ]"
          >
          <template v-if="item.kind === 'agent'">
            <div
              v-for="part in item.parts"
              :key="part.kind === 'group' ? part.group.id : part.pid"
              :data-part-id="part.kind === 'group' ? part.group.id : part.pid"
              class="chat-agent-part"
            >
              <div
                v-if="part.kind === 'group'"
                class="chat-work"
                :class="[
                  flash[part.group.id] === 'ok' ? 'chat-work--flash-ok' : '',
                  flash[part.group.id] === 'fail' ? 'chat-work--flash-fail' : '',
                  part.group.id === 'compact' && flash.compact === 'fail' ? 'chat-work--flash-fail' : '',
                  part.group.id === 'compact' ? 'chat-compacting' : '',
                  part.group.id === 'compact' && !part.group.wip ? 'chat-compacting--failed' : '',
                ]"
              >
                <div class="chat-work-head" :data-toggle-id="part.group.id" @click="toggle(part.group.id)">
                  <span class="chat-work-toggle"><SvgIcon :name="open[part.group.id] ? '▾' : '▸'" /></span>
                  <template v-if="part.group.wip && part.group.latest">
                    <span class="chat-ab-name">{{ part.group.latest.name }}</span>
                    <span class="chat-ab-dots">{{ '.'.repeat(dots) }}</span>
                    <span class="chat-ab-content">{{ part.group.latest.preview() }}</span>
                    <span class="chat-ab-time">{{ fmtSec(now - part.group.latest.startTs) }}</span>
                  </template>
                  <template v-else>
                    <span class="chat-ab-name">{{ groupDoneLabel(part.group) }}</span>
                    <span class="chat-ab-time">{{ fmtSec(part.group.durMs) }}</span>
                  </template>
                </div>
                <div v-if="open[part.group.id]" class="chat-work-body">
                  <div
                    v-for="b in part.group.bubbles"
                    :key="b.key"
                    class="chat-ab-sub"
                    :class="subClass(b)"
                  >
                    <div class="chat-ab-sub-head" :data-toggle-id="b.key" @click="toggle(b.key)">
                      <span class="chat-ab-sub-toggle"><SvgIcon :name="open[b.key] ? '▾' : '▸'" /></span>
                      <span class="chat-ab-sub-name">{{ b.name }}</span>
                      <span class="chat-ab-sub-time">{{ b.live ? fmtSec(now - b.startTs) : fmtSec(b.durMs) }}</span>
                    </div>
                    <div v-if="open[b.key]" class="chat-ab-sub-details">
                      <pre v-if="b.kind === 'thinking'" class="chat-ab-code">{{ b.detail }}</pre>
                      <template v-else-if="b.kind === 'tool' || b.kind === 'compaction'">
                        <pre v-if="b.args" class="chat-ab-code">{{ b.args }}</pre>
                        <div v-if="b.status !== 'pending' || b.detail" class="chat-ab-result" :class="{ 'chat-ab-result--error': b.isError }">
                          <pre class="chat-ab-code chat-ab-result-body">{{ b.detail }}</pre>
                        </div>
                      </template>
                      <pre v-else class="chat-ab-code chat-ab-bash">{{ b.detail }}</pre>
                    </div>
                  </div>
                </div>
              </div>

              <template v-else>
                <div v-if="renderMd" class="chat-msg-md" v-html="md(part.msg, part.text)" />
                <template v-else>{{ part.text ?? part.msg.text }}</template>
                <div v-if="part.msg.error" class="chat-aborted chat-aborted--error"><SvgIcon name="⚠" /> {{ part.msg.error }}</div>
              </template>
            </div>
          </template>

          <template v-else-if="item.kind === 'user'">
            <MessageImages
              v-if="item.msg.images?.length"
              :images="item.msg.images"
              @open="openReview(item.msg.images, $event)"
            />
            <div v-if="item.msg.text" class="chat-user-bubble">
              <div v-if="renderMd" class="chat-msg-md" v-html="md(item.msg)" />
              <template v-else>{{ item.msg.text }}</template>
            </div>
            <div v-if="item.msg.sendFailed" class="chat-resend" title="The backend did not accept this message — send it again">
              <span class="chat-resend-mark"><SvgIcon name="⚠" /></span> not sent
              <button class="chat-resend-btn" @click="store.resendMessage(props.sessionId, item.msg.id)"><SvgIcon name="↻" /> Resend</button>
            </div>
          </template>

          <template v-else-if="item.kind === 'custom'">
            <div class="chat-msg-meta">{{ roleLabel(item.msg) }} · {{ fmtMsgTime(item.msg.ts) }}</div>
            <div v-if="renderMd" class="chat-msg-md" v-html="md(item.msg)" />
            <template v-else>{{ item.msg.text }}</template>
            <div v-if="item.msg.sendFailed" class="chat-resend" title="The backend did not accept this message — send it again">
              <span class="chat-resend-mark"><SvgIcon name="⚠" /></span> not sent
              <button class="chat-resend-btn" @click="store.resendMessage(props.sessionId, item.msg.id)"><SvgIcon name="↻" /> Resend</button>
            </div>
            <div class="chat-msg-time">{{ fmtTime(item.msg.ts) }}</div>
          </template>

          <pre v-else-if="item.kind === 'system'" class="chat-system">{{ item.msg.text }}</pre>

          <div
            v-else-if="item.kind === 'summary'"
            class="chat-work chat-summary-ab"
            :data-toggle-id="'sum-' + item.msg.id"
            @click="toggle('sum-' + item.msg.id)"
          >
            <div class="chat-work-head">
              <span class="chat-work-toggle"><SvgIcon :name="open['sum-' + item.msg.id] ? '▾' : '▸'" /></span>
              <span class="chat-ab-name">Compaction summary</span>
              <span class="chat-ab-content chat-summary-ab-preview">{{ summaryPreview(item.msg.text) }}</span>
            </div>
            <div v-if="open['sum-' + item.msg.id]" class="chat-work-body">
              <pre class="chat-ab-code chat-summary-ab-body">{{ item.msg.text }}</pre>
            </div>
          </div>

        </div>
        </div>
      </template>
      </div>
      </div>
      <button
        v-if="showJumpBtn"
        class="chat-jump-btn"
        title="Scroll to bottom"
        @click="scrollToBottomNow"
      ><SvgIcon name="↓" /></button>
    </div>

    <div class="chat-composer">
      <div
        class="chat-composer-handle"
        title="Drag to resize the input · double-click to reset"
        @mousedown="startResize"
        @dblclick="resetResize"
      ><span class="chat-composer-grip" /></div>
      <div
        v-if="windowError"
        class="chat-banner chat-banner--error"
        @click="dismissError"
      >
        <SvgIcon name="⚠" /> {{ windowError }} (click to dismiss)
      </div>

        <div v-if="queue.length" class="chat-queue" data-testid="chat-queue">
          <div
            v-for="q in queue"
            :key="q.id"
            class="chat-queue-box"
            :class="{
              'chat-queue-box--viewable': !!q.images?.length,
              'chat-queue-box--compact': q.kind === 'compact',
              'chat-queue-box--model': q.kind === 'model',
              'chat-queue-box--drop': queueDragId !== null && queueOverId === q.id,
            }"
            :title="queueBoxTitle(q)"
            data-testid="chat-queue-box"
            @click="openQueueReview(q)"
            @dragover.prevent="onQueueDragOver(q)"
            @drop.prevent="onQueueDrop(q)"
          >
            <span
              class="chat-queue-grip"
              title="Drag to reorder"
              draggable="true"
              @dragstart="onQueueDragStart(q, $event)"
              @dragend="onQueueDragEnd"
            ><SvgIcon name="grip" /></span>
            <SvgIcon
              v-if="q.kind === 'compact'"
              name="⏳"
              class="chat-queue-img-ind"
            />
            <SvgIcon
              v-else-if="q.kind === 'model'"
              name="⇄"
              class="chat-queue-img-ind"
            />
            <SvgIcon v-else-if="q.images?.length" name="🖼" class="chat-queue-img-ind" />
            <span class="chat-queue-text" :title="queueLabel(q)">{{ queueLabel(q) }}</span>
            <button
              v-if="q.kind === 'message' || !q.kind"
              class="chat-queue-act"
              title="Edit this queued message"
              @click.stop="editQueued(q)"
            ><SvgIcon name="✎" /></button>
            <button
              class="chat-queue-act"
              title="Remove from queue"
              @click.stop="removeQueuedMessage(props.sessionId, q.id)"
            ><SvgIcon name="✕" /></button>
          </div>        </div>

        <div v-if="attachments.length" class="chat-attach-row">
          <div v-for="(a, i) in attachments" :key="i" class="chat-attach-chip">
            <img :src="a.url" class="chat-attach-thumb" alt="attachment" />
            <button
              class="chat-attach-remove"
              :title="'Remove attachment ' + (i + 1)"
              :disabled="!!composerBlock"
              @click="removeAttachment(i)"
            ><SvgIcon name="✕" /></button>
          </div>
        </div>

        <textarea
          ref="inputEl"
          v-model="input"
          class="chat-input"
          rows="1"
          :disabled="!!composerBlock"
          @keydown="onKeydown"
          @input="onComposerInput"
          @paste="onPaste"
        />
        <div class="chat-composer-actions">
          <button
            v-if="contextDisplay"
            class="chat-context"
            :class="contextClass"
            :title="contextTitle"
            :disabled="!!composerBlock || session?.compacting"
            @click="compactContext"
          >{{ contextDisplay }}</button>
          <button
            class="chat-reload-btn"
            :class="{ 'chat-reload-btn--ok': reloadedFlash }"
            :title="reloadTitle"
            :disabled="!!composerBlock || session?.compacting || session?.status === 'running' || reloadingContext"
            @click="reloadContextFiles"
          ><SvgIcon :name="reloadedFlash ? '✓' : '↻'" /></button>
          <button
            class="chat-image-btn"
            :title="attachments.length ? `Attach another image (${attachments.length}/4)` : 'Attach an image to send with your message'"
            :disabled="!!composerBlock || attachments.length >= 4"
            @click="pickImages"
          ><SvgIcon name="🖼" /></button>
          <input
            ref="fileInput"
            type="file"
            accept="image/*"
            multiple
            class="chat-image-input"
            @change="onFilesChosen"
          />
          <button
            v-if="actionMode === 'stop'"
            class="chat-send-btn chat-send-btn--stop"
            title="Interrupt generation"
            @click="stopGeneration"
          >Stop</button>
          <button
            v-else-if="actionMode === 'queue'"
            class="chat-send-btn chat-send-btn--queue"
            title="Queue this message — it sends automatically when the session finishes"
            :disabled="!!composerBlock"
            @click="queueMessage(false)"
          >Queue</button>
          <button
            v-else-if="actionMode === 'retry'"
            class="chat-send-btn chat-send-btn--retry"
            title="Retry the failed turn"
            @click="retryGeneration"
          >Retry</button>
          <button
            v-else
            class="chat-send-btn"
            :disabled="!!composerBlock || !hasContent"
            @click="send(false)"
          >Send</button>
        </div>

        <div v-if="composerBlock" class="chat-composer-block" role="alert">
          <div class="chat-composer-block-banner">
            <SvgIcon name="⚠" /> {{ composerBlock }}
          </div>
        </div>
    </div>

    <div
      v-if="editingQueue"
      class="chat-queue-edit"
      data-testid="chat-queue-edit"
      @click.self="closeQueueEdit"
    >
      <div class="chat-queue-edit-card">
        <div class="chat-queue-edit-title">Edit queued message</div>
        <textarea
          ref="queueEditEl"
          v-model="editingText"
          class="chat-queue-edit-text"
          rows="6"
          @keydown="onQueueEditKeydown"
        />
        <div class="chat-queue-edit-actions">
          <button class="chat-queue-edit-btn" @click="closeQueueEdit">Cancel</button>
          <button
            class="chat-queue-edit-btn chat-queue-edit-btn--primary"
            :disabled="!editingText.trim()"
            @click="saveQueueEdit"
          >Save</button>
        </div>
      </div>
    </div>

    <ImageReview
      v-if="review"
      :images="review.images"
      :start="review.start"
      @close="review = null"
    />

    <ImageReview
      v-if="queueReview"
      :images="queueReview.images ?? []"
      :start="0"
      :text="queueReview.text"
      @close="queueReview = null"
    />
  </div>
</template>
