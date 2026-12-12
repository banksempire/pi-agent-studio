import fs from 'node:fs';
import path from 'node:path';

const outFile = process.env.STUB_TUI_ARGV_FILE;
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(
    outFile,
    JSON.stringify(
      {
        script: process.argv[1] ?? null,
        argv: process.argv.slice(2),
        agentDir: process.env.PI_CODING_AGENT_DIR ?? null,
        sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR ?? null,
      },
      null,
      2,
    ),
  );
}
if (process.env.STUB_TUI_STDOUT) process.stdout.write(`${process.env.STUB_TUI_STDOUT}\n`);
process.exit(7);
