const fs = require('node:fs');
const path = require('node:path');

const PRODUCT_ROOT = path.join(__dirname, '..');
const PRODUCT_SKILLS = path.join(PRODUCT_ROOT, 'skills');
const WORKSPACE_SKILLS = '/workspace/sf/.pi/skills';

const SKILLS = ['pdca', 'debug', 'pi-studio-services', 'forum'];
const ROLE_SKILLS = ['pdca', 'debug'];

function makeReporter() {
  let failed = false;
  const report = (name, ok, extra = '') => {
    console.log(`${ok ? '  ✓' : '  ✗ FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) failed = true;
  };
  return { report, isFailed: () => failed };
}

function frontmatterOf(content) {
  const m = String(content).match(/^---\n([\s\S]*?)\n---/);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(name|description):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^"(.*)"$/, '$1');
  }
  return fm;
}

function normalizeWorkspace(name, content) {
  let out = String(content);
  if (name === 'debug') {
    out = out.replace(/^description: ([^\n]+)$/m, (line, value) => {
      const v = value.trim();
      return v.startsWith('"') ? line : `description: "${v}"`;
    });
  }
  if (name === 'pdca') {
    out = out.replaceAll(
      'workspace workflow in `/workspace/sf/AGENTS.md`',
      "workspace workflow in the pair root's `AGENTS.md`",
    );
    out = out.replaceAll(
      'v2 board at `/workspace/sf/.forum` (`PI_STUDIO_FORUM_DIR`)',
      'v2 board under the PAS state root (`states/forum/`)',
    );
  }
  return out;
}

function machineLayoutRefs(content) {
  const hits = [];
  if (content.includes('/workspace/')) hits.push('/workspace/ path');
  if (content.includes('/home/')) hits.push('/home/ path');
  if (/\bmbp\b/.test(content)) hits.push('machine hostname mbp');
  if (/PI_STUDIO_FORUM_DIR|PI_STUDIO_SESSIONS|PI_STUDIO_STATE_DIR|PI_STUDIO_CONFIG_DIR/.test(content))
    hits.push('removed path-type env var');
  if (/1700\d|1701\d|7494|8494|8495/.test(content)) hits.push('hardcoded port');
  return hits;
}

(async () => {
  const { report, isFailed } = makeReporter();
  console.log('pi-agent-studio product skills drift guard');
  console.log(
    'rules: debug+pdca must equal the workspace copy byte-for-byte once the mirrored-in-waiting',
    'genericizations are applied to the workspace copy (idempotent, no-op after the coordinator mirrors them);',
    'pi-studio-services+forum are deliberately genericized, so only their frontmatter name/description and',
    'existence are asserted — the workspace copies may drift in their machine-specific parts;',
    'pair assertions apply only while the workspace copy exists (removed at cutover)',
  );

  for (const name of SKILLS) {
    const productPath = path.join(PRODUCT_SKILLS, name, 'SKILL.md');
    report(`${name}: product SKILL.md exists`, fs.existsSync(productPath), productPath);
    if (!fs.existsSync(productPath)) continue;
    const product = fs.readFileSync(productPath, 'utf-8');
    const fm = frontmatterOf(product);
    report(`${name}: frontmatter name matches dir`, fm?.name === name, `name=${fm?.name}`);
    report(
      `${name}: frontmatter description non-empty`,
      typeof fm?.description === 'string' && fm.description.trim() !== '',
    );
    const refs = machineLayoutRefs(product);
    report(`${name}: product copy free of machine layout refs`, refs.length === 0, refs.join(', '));

    const workspacePath = path.join(WORKSPACE_SKILLS, name, 'SKILL.md');
    if (!fs.existsSync(workspacePath)) {
      report(`${name}: workspace copy absent (post-cutover) — pair assertions skipped`, true);
      continue;
    }
    const workspace = fs.readFileSync(workspacePath, 'utf-8');
    if (name === 'pi-studio-services' || name === 'forum') {
      const wfm = frontmatterOf(workspace);
      report(
        `${name}: workspace copy frontmatter name/description match product (body may drift in machine-specific parts)`,
        wfm?.name === fm.name && wfm?.description === fm.description,
        `workspace name=${wfm?.name} descMatch=${wfm?.description === fm.description}`,
      );
      continue;
    }
    const normalized = normalizeWorkspace(name, workspace);
    report(
      `${name}: workspace SKILL.md matches product copy (after idempotent genericization substitutions)`,
      normalized === product,
      normalized === product ? '' : `run diff ${workspacePath} ${productPath}`,
    );
    if (ROLE_SKILLS.includes(name)) {
      const productRoles = path.join(PRODUCT_SKILLS, name, 'roles.json');
      const workspaceRoles = path.join(WORKSPACE_SKILLS, name, 'roles.json');
      report(`${name}: product roles.json exists`, fs.existsSync(productRoles));
      if (!fs.existsSync(workspaceRoles)) {
        report(`${name}: workspace roles.json absent (post-cutover) — pair assertion skipped`, true);
        continue;
      }
      const a = fs.readFileSync(productRoles);
      const b = fs.readFileSync(workspaceRoles);
      report(`${name}: roles.json byte-identical to workspace copy`, a.equals(b));
    }
  }

  process.exit(isFailed() ? 1 : 0);
})();
