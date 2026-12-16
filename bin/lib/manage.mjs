import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  backendPortFor,
  deployment,
  PRODUCT_ROOT,
  pidfilePath,
  SERVICE_NAMES,
  serviceNamesFor,
  workspaceHooksDir,
  workspaceRepos,
} from './deployment.mjs';
import { alive, clearPidfile, readPidfile } from './proc.mjs';
import { CliError, httpJson, listStatesSafe, pingBackend, portHeld } from './stack.mjs';
import { errSym, formatBytes, okSym, paint, warnSym } from './ui.mjs';

function git(args, cwd, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    if (allowFail) return null;
    throw new CliError(`git ${args.join(' ')} failed in ${cwd}: ${e.stderr ?? e.message}`, 1);
  }
}

function heapSnapshots(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => /^Heap-\d+\.heapsnapshot$/.test(f));
  } catch {
    return [];
  }
}

export async function cmdGuard(out, { action = 'status' } = {}) {
  const hooksDir = workspaceHooksDir();
  if (action === 'install') {
    for (const f of ['pre-commit', 'pre-push']) {
      const p = path.join(hooksDir, f);
      if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
    }
    for (const repo of workspaceRepos()) {
      git(['config', 'core.hooksPath', hooksDir], repo);
      out.line(`${okSym} ${path.basename(repo)} → core.hooksPath ${hooksDir}`);
    }
    return;
  }
  for (const repo of workspaceRepos()) {
    const cur = git(['config', 'core.hooksPath'], repo, { allowFail: true });
    out.line(`${path.basename(repo)}: ${cur ?? '(not set) — pi-agent-studio guard install'}`);
  }
}

function guardCheck(results) {
  const hooksDir = workspaceHooksDir();
  let missing = false;
  let repos;
  try {
    repos = workspaceRepos();
  } catch (e) {
    results.push({ scope: 'guard', name: 'repositories', level: 'err', detail: String(e?.message ?? e) });
    return;
  }
  for (const repo of repos) {
    const cur = git(['config', 'core.hooksPath'], repo, { allowFail: true });
    if (cur === hooksDir) {
      results.push({ scope: 'guard', name: path.basename(repo), level: 'ok', detail: 'hooks active' });
    } else {
      missing = true;
      results.push({
        scope: 'guard',
        name: path.basename(repo),
        level: 'warn',
        detail: 'core.hooksPath not set — pi-agent-studio guard install',
      });
    }
  }
  return missing;
}

export async function cmdDoctor(out, opts = {}) {
  const results = [];
  const dep = deployment();
  const push = (scope, name, level, detail) => results.push({ scope, name, level, detail });
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  push(
    'env',
    'node version',
    nodeMajor >= 18 ? 'ok' : 'err',
    nodeMajor >= 18 ? `${nodeMajor}.x` : `node ${nodeMajor}.x too old (need >= 18)`,
  );
  const guardMissing = guardCheck(results);
  const repo = dep.repoRoot;
  if (!fs.existsSync(path.join(repo, 'package.json'))) {
    push(
      'deployment',
      'repo',
      'err',
      `not found at ${repo} — check PI_STUDIO_APP_DIR and the settings appDir`,
    );
  } else {
    push('deployment', 'repo', 'ok', repo);
    if (!fs.existsSync(path.join(repo, 'node_modules'))) {
      push('deployment', 'node_modules', 'err', `missing in ${repo}`);
    } else {
      push('deployment', 'node_modules', 'ok', '');
    }
    if (!fs.existsSync(path.join(dep.sfRoot, 'src'))) {
      push('deployment', 'sf sibling', 'err', `${dep.sfRoot} is not a StudioFramework checkout`);
    } else {
      push('deployment', 'sf sibling', 'ok', '');
      if (!fs.existsSync(path.join(dep.sfRoot, 'node_modules'))) {
        push('deployment', 'sf node_modules', 'warn', `missing in ${dep.sfRoot}`);
      } else {
        push('deployment', 'sf node_modules', 'ok', '');
      }
    }
  }
  const backendRec = readPidfile(pidfilePath('backend'));
  for (const service of serviceNamesFor(dep)) {
    const rec = readPidfile(pidfilePath(service));
    if (!rec?.pid) continue;
    if (!alive(rec.pid)) push('pidfile', service, 'warn', `stale (pid ${rec.pid} dead)`);
  }
  if (dep.serve === 'dist') {
    if (backendRec?.pid && alive(backendRec.pid)) {
      push(
        'web port',
        'owned',
        'ok',
        `:${dep.webPort} held by the backend (dist mode, pid ${backendRec.pid})`,
      );
    } else if (await portHeld(dep.webPort, dep.host === '0.0.0.0' ? '0.0.0.0' : dep.host)) {
      push('web port', 'foreign holder', 'err', `:${dep.webPort} held by a foreign process`);
    } else {
      push('web port', 'free', 'ok', `:${dep.webPort}`);
    }
  } else {
    const webRec = readPidfile(pidfilePath('web'));
    if (webRec?.pid && alive(webRec.pid)) {
      push('web port', 'owned', 'ok', `:${dep.webPort} held by our web (pid ${webRec.pid})`);
    } else if (await portHeld(dep.webPort, dep.host === '0.0.0.0' ? '0.0.0.0' : dep.host)) {
      push('web port', 'foreign holder', 'err', `:${dep.webPort} held by a foreign process`);
    } else {
      push('web port', 'free', 'ok', `:${dep.webPort}`);
    }
  }
  if (backendRec?.pid && alive(backendRec.pid)) {
    const port = Number(backendRec.port ?? backendPortFor(dep));
    const ping = await pingBackend(port);
    push('backend', 'ping', ping.ok ? 'ok' : 'err', ping.ok ? '' : `unreachable on :${port}`);
    if (ping.ok) {
      const states = await listStatesSafe(port);
      if (states) push('backend', 'agents', 'info', `${states.length} open`);
      const r = await httpJson(port);
      if (r.status !== 200 || !r.json?.ok) push('backend', 'health', 'err', `:${port} not healthy`);
      else {
        const mem = r.json.mem ?? {};
        const heapPct = mem.heapLimit ? (mem.heapUsed / mem.heapLimit) * 100 : 0;
        if (heapPct >= 85 || (mem.rss ?? 0) >= 1.7 * 1024 * 1024 * 1024) {
          push(
            'backend',
            'health',
            'warn',
            `rss ${formatBytes(mem.rss)} · heap ${heapPct.toFixed(0)}% near ceiling`,
          );
        } else {
          push(
            'backend',
            'health',
            'ok',
            `rss ${formatBytes(mem.rss)} · ${r.json.sseClients ?? 0} sse clients`,
          );
        }
      }
    }
  }
  const snaps = heapSnapshots(repo);
  if (snaps.length > 0) {
    const bytes = snaps.reduce((a, f) => a + fs.statSync(path.join(repo, f)).size, 0);
    push('heap snapshots', 'files', 'warn', `${snaps.length} file(s), ${formatBytes(bytes)} in ${repo}`);
  }
  if (opts.fix) {
    let fixed = 0;
    if (guardMissing) {
      try {
        await cmdGuard(out, { action: 'install' });
        fixed += 1;
      } catch (e) {
        out.line(`${warnSym} guard install skipped: ${e?.message ?? e}`);
      }
    }
    for (const service of SERVICE_NAMES) {
      const file = pidfilePath(service);
      const rec = readPidfile(file);
      if (rec?.pid && !alive(rec.pid)) {
        clearPidfile(file);
        fixed += 1;
      }
    }
    out.line(`${okSym} applied ${fixed} fix(es)`);
  }
  if (out.json) {
    out.raw(`${JSON.stringify({ results })}\n`);
    return;
  }
  for (const r of results) {
    const sym = r.level === 'ok' ? okSym : r.level === 'err' ? errSym : warnSym;
    const scope = r.level === 'info' ? paint('gray', `[${r.scope}]`) : `[${r.scope}]`;
    out.line(`  ${sym} ${scope} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  const errs = results.filter((r) => r.level === 'err').length;
  const warns = results.filter((r) => r.level === 'warn').length;
  out.line(paint('gray', `  ${errs} error(s), ${warns} warning(s)`));
  if (errs > 0 && !opts.fix) process.exitCode = 1;
}

export async function cmdClean(out, opts = {}) {
  const doSnaps = opts.snapshots;
  const doPidfiles = opts.pidfiles;
  const all = !doSnaps && !doPidfiles;
  let count = 0;
  if (doPidfiles || all) {
    for (const service of SERVICE_NAMES) {
      const file = pidfilePath(service);
      const rec = readPidfile(file);
      if (rec?.pid && !alive(rec.pid)) {
        clearPidfile(file);
        count += 1;
      }
    }
  }
  if (doSnaps || all) {
    const dep = deployment();
    for (const dir of [...new Set([PRODUCT_ROOT, dep.repoRoot])]) {
      for (const f of heapSnapshots(dir)) {
        fs.rmSync(path.join(dir, f));
        count += 1;
      }
    }
  }
  out.line(`${okSym} cleaned ${count} item(s)`);
}

export async function cmdOpen(out, opts = {}) {
  const dep = deployment(opts);
  const host = dep.host === '0.0.0.0' || !dep.host ? '127.0.0.1' : dep.host;
  const rel = String(opts.path ?? '').replace(/^\/+/, '');
  const url = `http://${host}:${dep.webPort}/${rel}`;
  const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.unref();
  child.once('error', () => out.line(url));
  out.line(`${okSym} ${url}`);
}
