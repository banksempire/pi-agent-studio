const SHOW_RESULT_MAX_LINES = 2000;
const SHOW_RESULT_MAX_BYTES = 50 * 1024;

export function showPaged(rendered, offset, limit) {
  const all = String(rendered ?? '').split('\n');
  const start = Math.min(Math.max(0, Math.trunc(Number(offset) || 0)), all.length);
  const n = Number(limit);
  const userLimited = Number.isFinite(n) && n > 0;
  const endWanted = Math.min(all.length, start + (userLimited ? Math.trunc(n) : SHOW_RESULT_MAX_LINES));
  let end = endWanted;
  let bytes = 0;
  let cut = start;
  while (cut < end) {
    const size = Buffer.byteLength(all[cut], 'utf8') + 1;
    if (cut > start && bytes + size > SHOW_RESULT_MAX_BYTES) break;
    bytes += size;
    cut += 1;
  }
  end = Math.min(end, cut);
  const picked = all.slice(start, end);
  let bodyText = picked.join('\n');
  if (end === start + 1 && end < endWanted) {
    bodyText = `${byteSafeCut(bodyText, SHOW_RESULT_MAX_BYTES)}\n… [this single line exceeds the ${SHOW_RESULT_MAX_BYTES}-byte budget - cut here; page it with limit/offset or read the full entry file with bash]`;
  }
  const head = `lines ${start + 1}-${end} of ${all.length}`;
  if (end >= all.length || (userLimited && end === endWanted)) return `${head}\n${bodyText}`;
  return `${head}\n${bodyText}\n… [truncated - showing lines ${start + 1}-${end} of ${all.length} - use offset=${end} to continue]`;
}

export function byteSafeCut(text, maxBytes) {
  let bytes = 0;
  let cut = 0;
  while (cut < text.length) {
    const code = text.codePointAt(cut);
    const width = code >= 0x10000 ? 4 : code >= 0x800 ? 3 : code >= 0x80 ? 2 : 1;
    if (bytes + width > maxBytes) break;
    bytes += width;
    cut += code >= 0x10000 ? 2 : 1;
  }
  return text.slice(0, cut);
}
