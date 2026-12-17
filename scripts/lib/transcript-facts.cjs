const fs = require('node:fs');

const textOf = (content) =>
  (Array.isArray(content) ? content : [])
    .map((b) => (b?.type === 'text' ? String(b.text ?? '') : ''))
    .join('\n')
    .trim();

const timestampMs = (value) => {
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
};

function transcriptFacts(file) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    raw = '';
  }
  let header = null;
  let book = null;
  let interruptedEntry = null;
  let modelChange = null;
  let thinkingChange = null;
  let firstUser = null;
  let lastAssistant = null;
  let lastSettled = null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e = null;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'custom' && e.customType === 'interrupted') {
      interruptedEntry = e;
      continue;
    }
    lastSettled = e;
    if (e.type === 'session') header = e;
    else if (e.type === 'custom' && e.customType === 'subagent-run') book = e;
    else if (e.type === 'model_change') modelChange = e;
    else if (e.type === 'thinking_level_change') thinkingChange = e;
    else if (e.type === 'message' && e.message?.role === 'user') firstUser = firstUser ?? e.message;
    else if (e.type === 'message' && e.message?.role === 'assistant') lastAssistant = e.message;
  }
  const interruptedError = interruptedEntry?.data?.error ?? 'interrupted before completion';
  const stopReason = lastAssistant?.stopReason;
  let status;
  let error;
  if (interruptedEntry) {
    status = 'interrupted';
    error = interruptedError;
  } else if (stopReason === 'stop' || stopReason === 'length') {
    status = 'completed';
    error = '';
  } else if (stopReason === 'error' || stopReason === 'aborted') {
    status = 'failed';
    error = lastAssistant?.errorMessage || stopReason;
  } else {
    status = 'interrupted';
    error = interruptedError;
  }
  return {
    parent: book?.data?.parent ?? null,
    label: book?.data?.label ?? null,
    node: book?.data?.node ?? null,
    item: book?.data?.item ?? null,
    role: book?.data?.role ?? null,
    tier: book?.data?.tier ?? null,
    model: book?.data?.model ?? null,
    thinking: book?.data?.thinking ?? null,
    modelApplied: book?.data?.modelApplied ?? null,
    thinkingApplied: book?.data?.thinkingApplied ?? null,
    mode: book?.data?.mode ?? null,
    branch: book?.data?.branch ?? null,
    rowModel: modelChange
      ? `${modelChange.provider}/${modelChange.modelId}`
      : (book?.data?.modelApplied ?? null),
    rowThinking: thinkingChange ? thinkingChange.thinkingLevel : (book?.data?.thinkingApplied ?? null),
    prompt: textOf(firstUser?.content ?? []),
    result: textOf(lastAssistant?.content ?? []),
    status,
    error,
    startedAt: timestampMs(header?.timestamp),
    finishedAt: timestampMs(lastSettled?.timestamp),
  };
}

module.exports = { transcriptFacts };
