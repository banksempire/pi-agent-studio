export function createToolTelemetry(journal) {
  return {
    onEvent(ev) {
      if (!ev?.toolName) return;
      try {
        if (ev.type === 'tool_execution_start') {
          journal?.recordToolCall(ev.toolName);
        } else if (ev.type === 'tool_execution_end' && ev.isError) {
          journal?.recordToolError(ev.toolName);
        }
      } catch {}
    },
  };
}
