import { toDisplayMessage } from '../../pi-nest/src/sdk-bridge.mjs';

const displayMessageMemo = new WeakMap();

export function memoizedToDisplayMessage(message) {
  const cached = displayMessageMemo.get(message);
  if (cached) return cached;
  const d = toDisplayMessage(message);
  if (d) displayMessageMemo.set(message, d);
  return d;
}
