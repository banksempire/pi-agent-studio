import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cmdDaemon } from './lib/daemon.mjs';
import { cmdJobs } from './lib/jobs.mjs';
import * as manage from './lib/manage.mjs';
import { cmdMigrate, cmdMigrateLayout } from './lib/migrate.mjs';
import { cmdPeakHours } from './lib/peak-hours.mjs';
import {
  CliError,
  cmdAbort,
  cmdAgents,
  cmdDown,
  cmdFinishRestart,
  cmdKill,
  cmdLogs,
  cmdRestart,
  cmdStatus,
  cmdUp,
} from './lib/stack.mjs';
import { cmdSubagents } from './lib/subagents.mjs';
import { cmdTui } from './lib/tui.mjs';
import { makeOut } from './lib/ui.mjs';

const VERSION = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
).version;

const USAGE = `pi-agent-studio — manage the local pi-agent-studio stack (backend · web)

usage: pi-agent-studio <command> [options]

one container, one deployment: commands target the local stack implicitly —
no instance selection. The code root is the configured app dir
(PI_STUDIO_APP_DIR env > settings appDir); volatile state lives at the XDG
homes (PAEP-0010).

commands:
  up [service]              start the stack (backend → web), health-gated;
                            adopts an already-running service via pidfile +
                            health probe; refuses (exit 4) when a fixed port
                            is held by a foreign process
  down [service]            stop the stack; 'down backend' also stops web —
                            the stack is the resource unit (restart backend
                            does not cascade); backend stops gracefully
                            (drains agents, spills queued prompts)
  restart <service>         stop + start one service; restart backend is
                            graceful: in-flight prompts drain (abort at the
                            deadline), queued prompts spill to disk and are
                            restored on boot; refused without --yes when no
                            backend code changed since start
  kill <service> [--force]  hard stop (SIGTERM → short grace → SIGKILL);
                            guarded while agents are live
  status [service]          stack overview table; --json for machine output
  logs [service] [-f] [-n N]  tail managed service logs
  agents                    live agents on the backend
  abort <agent-id>          abort one agent
  tui [args…]               run the bundled pi TUI against the config home's
                            agent profile; everything after 'tui' is passed
                            through to the pi CLI unchanged
  daemon                    deployment supervisor (the compose entrypoint):
                            bootstraps the stack (npm ci only when node_modules
                            is missing) and keeps it alive — a down service with
                            no CLI lock held is brought back at most 10
                            consecutive retries 6s apart, then gave-up (a
                            state-home daemon-status.json + audit entry; an
                            explicit up or a daemon restart re-engages it);
                            SIGTERM/SIGINT stops the stack gracefully, exit 0
  subagents ls [--session <id>]
                            list sub-agent runs derived from their transcripts,
                            under the sessions root; --session limits to one parent
  subagents gc [--session <id>] [--before <30m|2h|1d|iso-ts>] [--all] [--dry-run]
                            remove finished sub-agent transcripts and their legacy
                            debris from disk, never a live or running one; --before
                            by end time; --dry-run lists; removal failures reported
  jobs list                 scheduled jobs on the backend
  jobs add <name> …         add a job (--at <time> | --cron <expr> | --nonpeak
                            with --model — daily, scheduler-picked in
                            off-peak hours; --message,
                            --session <file> | --cwd <dir> [--mode new|reuse],
                            --model, --think, --missed coalesce|skip)
  jobs edit <id> …          update a job (--name/--message/--at/--cron/--cwd/…)
  jobs rm <id>              delete a job and its run history
  jobs run <id> [--wait <sec>]
                            fire a job now (manual run, schedule untouched);
                            --wait <sec> follows the run (default 600s),
                            0 = exit right after firing
  jobs enable|disable <id>  toggle a job
  jobs runs <id> [-n N]     run history for a job
  peak-hours list [--provider <id>]
                            peak-hour windows (id, model, window, UTC, on, note)
  peak-hours add …          add window(s) — --provider <id> for every catalog
                            model or --model <provider/model>; --start/--end HH:MM
                            on the --offset clock (UTC+8 | +8 | -5:30 | minutes);
                            --note, --disabled; identical windows are skipped
  peak-hours rm <id> | --key <provider/model> | --provider <id>
                            delete window(s)
  peak-hours enable|disable <id>
                            toggle a window
  doctor [--fix]            diagnostics; --fix clears stale pidfiles and
                            installs the git guard hooks when missing
  guard [install|status]    install/inspect core.hooksPath on every repository
                            (workspace-level hooks dir; pre-commit: main-branch
                            rule + biome gate; pre-push: typecheck)
  clean [--snapshots] [--pidfiles]
                            remove heap snapshots / dead-service pidfiles
  open [--path /]           open the deployment's web URL
  migrate-from-pi [--source <dir>] [--dry-run] [--yes]
                            one-time copy migration of an old pi agent dir
                            (default ~/.pi/agent) into the XDG layout homes:
                            profile files/dirs → config/agent/, sessions/ →
                            data/sessions/, journal + session states → data/,
                            forum store → data/forum/ when it lives under the
                            source; copy-only: entries already present at the
                            target are skipped (the journal is never
                            overwritten) and nothing under the source is
                            touched; env-injected keys are not migrated;
                            --dry-run prints the manifest and exits 0;
                            without --yes the manifest is printed and exit 1
                            asks for explicit consent
  migrate-layout [--source <dir>] [--dry-run] [--yes]
                            one-time copy migration of a legacy PAS root
                            (default ~/.pi-agent-studio; --source also accepts
                            a dev .studio/state root or a .studio pair root)
                            into the XDG homes: config/ → the config home,
                            states/ split by layer (sessions, journal, forum,
                            stores → data; audit, logs, pids → state),
                            cache/ → the cache home; copy-only: entries
                            already present at the target are skipped (the
                            journal is never overwritten), nothing under the
                            source is touched, a .migrated-xdg marker lands in
                            the legacy root, and the run is audited; --dry-run
                            prints the manifest and exits 0; without --yes the
                            manifest is printed and exit 1 asks for explicit
                            consent

options:
  --port web=17004          port override for this invocation (web|backend);
                            ports resolve args > env > settings.json > defaults
                            (web 17000, backend loopback 7494 — no picking,
                            no ranges)
  --sessions <dir>          sessions dir override
  --host <host>             web bind host override
  --allow-host <name>       extra vite allowedHosts entry for web (repeatable or
                            comma-separated); machine-specific names belong here,
                            passed at start — not in vite.config.ts
  --json                    machine-readable output (ndjson events for up)
  -q, --quiet               suppress human output
  --yes                     skip guard prompts (backend restart/kill)

config precedence: CLI args > environment (PI_STUDIO_*, XDG_*_HOME,
PI_STUDIO_APP_DIR) > settings.json (the config home) > built-in defaults.
Services are wired via argv, never via injected env: their environ stays
exactly as the caller set it, and each service resolves argv > env > defaults`;

function parseRest(rest, valueFlags = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if ((t.startsWith('--') || t.startsWith('-')) && t.length > 1 && !/^-\d+$/.test(t)) {
      const body = t.replace(/^--?/, '');
      const eq = body.indexOf('=');
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
        continue;
      }
      if (valueFlags.includes(body)) {
        if (i + 1 >= rest.length) throw new CliError(`--${body} expects a value`, 2);
        flags[body] = rest[++i];
        continue;
      }
      flags[body] = true;
    } else {
      positional.push(t);
    }
  }
  return { positional, flags };
}

function portSpec(value) {
  const out = {};
  if (!value) return out;
  for (const part of String(value).split(',')) {
    const [k, p] = part.split('=');
    if (k && p && Number.isFinite(Number(p))) out[k.trim()] = Number(p);
  }
  return out;
}

function normalizeAllowHosts(values) {
  const out = new Set();
  for (const value of values ?? []) {
    for (const part of String(value).split(',')) {
      const host = part.trim();
      if (host) out.add(host);
    }
  }
  return [...out];
}

function extractAllowHosts(args) {
  const collected = [];
  for (let i = args.length - 1; i >= 0; i--) {
    const t = args[i];
    if (t === '--allow-host') {
      if (i + 1 >= args.length) throw new CliError('--allow-host expects a value', 2);
      collected.unshift(...String(args[i + 1]).split(','));
      args.splice(i, 2);
    } else if (t.startsWith('--allow-host=')) {
      collected.unshift(...t.slice(13).split(','));
      args.splice(i, 1);
    }
  }
  return normalizeAllowHosts(collected);
}

async function main() {
  const argv = process.argv.slice(2);
  let json = false;
  let quiet = false;
  const rest = [];
  let passthrough = null;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (passthrough !== null) {
      passthrough.push(t);
      continue;
    }
    if (t === '-i' || t === '--instance' || t.startsWith('--instance=')) {
      throw new CliError(
        "'-i/--instance' is removed — one deployment per container; run commands bare (PAEP-0009)",
        2,
      );
    }
    if (t === '--json') json = true;
    else if (t === '-q' || t === '--quiet') quiet = true;
    else if (t === '-h' || t === '--help' || t === 'help') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    } else if (t === '--version' || t === 'version') {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    } else if (t === 'tui' && rest.length === 0) {
      rest.push(t);
      passthrough = [];
    } else rest.push(t);
  }
  if (rest.length === 0) {
    process.stdout.write(`${USAGE}\n`);
    return 2;
  }
  const out = makeOut({ json, quiet });
  const command = rest[0];
  const args = rest.slice(1);

  switch (command) {
    case 'up': {
      const allowHosts = extractAllowHosts(args);
      const { positional, flags } = parseRest(args, ['port', 'sessions', 'host']);
      await cmdUp(out, {
        service: positional[0] ?? null,
        port: portSpec(flags.port),
        sessions: flags.sessions,
        host: flags.host,
        allowHosts,
      });
      return 0;
    }
    case 'down': {
      const { positional, flags } = parseRest(args, []);
      await cmdDown(out, {
        service: positional[0] ?? null,
        force: !!flags.force,
        yes: !!flags.yes,
      });
      return 0;
    }
    case '__finish-restart': {
      const { flags } = parseRest(args, ['old-pid', 'deadline-ms']);
      await cmdFinishRestart({
        oldPid: Number(flags['old-pid'] ?? 0) || 0,
        deadlineMs: Number(flags['deadline-ms'] ?? 0) || 0,
      });
      return 0;
    }
    case 'restart':
    case 'kill': {
      const allowHosts = extractAllowHosts(args);
      const { positional, flags } = parseRest(args, ['port', 'sessions', 'host']);
      const service = positional[0];
      if (!service) throw new CliError(`${command} requires a service: backend | web`, 2);
      const opts = {
        service,
        force: !!flags.force,
        yes: !!flags.yes,
        port: portSpec(flags.port),
        host: flags.host,
        allowHosts,
      };
      if (command === 'restart') await cmdRestart(out, opts);
      else await cmdKill(out, opts);
      return 0;
    }
    case 'status': {
      const { positional } = parseRest(args, []);
      await cmdStatus(out, { service: positional[0] ?? null });
      return 0;
    }
    case 'logs': {
      const { positional, flags } = parseRest(args, ['lines', 'n']);
      await cmdLogs(out, {
        service: positional[0] ?? null,
        follow: !!flags.f || !!flags.follow,
        lines: Number(flags.lines ?? flags.n ?? 40),
      });
      return 0;
    }
    case 'agents': {
      await cmdAgents(out);
      return 0;
    }
    case 'abort': {
      const { positional } = parseRest(args, []);
      if (!positional[0]) throw new CliError('abort requires an agent id', 2);
      await cmdAbort(out, positional[0]);
      return 0;
    }
    case 'tui': {
      process.exitCode = await cmdTui(passthrough ?? []);
      return process.exitCode;
    }
    case 'daemon': {
      await cmdDaemon(out);
      return 0;
    }
    case 'subagents': {
      await cmdSubagents(out, args);
      return 0;
    }
    case 'jobs': {
      await cmdJobs(out, args);
      return 0;
    }
    case 'peak-hours': {
      await cmdPeakHours(out, args);
      return 0;
    }
    case 'guard': {
      const { positional } = parseRest(args, []);
      await manage.cmdGuard(out, { action: positional[0] ?? 'status' });
      return 0;
    }
    case 'doctor': {
      const { flags } = parseRest(args, []);
      await manage.cmdDoctor(out, { fix: !!flags.fix });
      return process.exitCode ?? 0;
    }
    case 'clean': {
      const { flags } = parseRest(args, []);
      await manage.cmdClean(out, {
        snapshots: !!flags.snapshots,
        pidfiles: !!flags.pidfiles,
      });
      return 0;
    }
    case 'open': {
      const { flags } = parseRest(args, ['path']);
      await manage.cmdOpen(out, { path: flags.path });
      return 0;
    }
    case 'migrate-from-pi': {
      const { flags } = parseRest(args, ['source']);
      await cmdMigrate(out, {
        source: flags.source ?? null,
        dryRun: !!flags['dry-run'],
        yes: !!flags.yes,
      });
      return process.exitCode ?? 0;
    }
    case 'migrate-layout': {
      const { flags } = parseRest(args, ['source']);
      await cmdMigrateLayout(out, {
        source: flags.source ?? null,
        dryRun: !!flags['dry-run'],
        yes: !!flags.yes,
      });
      return process.exitCode ?? 0;
    }
    default:
      process.stderr.write(`unknown command: ${command}\n\n${USAGE}\n`);
      return 2;
  }
}

process.on('SIGINT', () => {
  process.exit(130);
});

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((e) => {
    const code = e instanceof CliError ? e.exitCode : 1;
    process.stderr.write(`\u001b[31merror:\u001b[0m ${e.message}\n`);
    process.exit(code);
  });
