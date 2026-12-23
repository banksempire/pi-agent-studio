const GENERIC_NON_PRODUCT_PAIR_SKILLS = new Set(['development-pipeline', 'instruction-writing', 'forum']);

function leakRefs(name, content) {
  const hits = [];
  if (content.includes('/workspace/')) hits.push('/workspace/ path');
  if (content.includes('/home/')) hits.push('/home/ path');
  if (/\bmbp\b/.test(content)) hits.push('machine hostname mbp');
  if (/PI_STUDIO_FORUM_DIR|PI_STUDIO_SESSIONS|PI_STUDIO_STATE_DIR|PI_STUDIO_CONFIG_DIR/.test(content))
    hits.push('removed path-type env var');
  if (/1700\d|1701\d|7494|8494|8495/.test(content)) hits.push('hardcoded port');
  if (/quant-studio|qs-server|\bQS_/.test(content)) hits.push('quant-studio reference');
  if (/states\/forum/.test(content)) hits.push('stale states/forum path');
  if (/(?<!git )worktree (?:add-task|rm-task|add\b|rm\b)/.test(content))
    hits.push('removed CLI worktree command');
  if (/biome check/.test(content)) hits.push('workspace-specific biome check');
  if (GENERIC_NON_PRODUCT_PAIR_SKILLS.has(name) && /StudioFramework/.test(content))
    hits.push('StudioFramework reference in generic skill');
  return hits;
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function crossSkillRoleRefs(text, ownership, skillName) {
  const content = String(text ?? '');
  const hits = [];
  for (const [role, owner] of ownership.entries()) {
    if (owner === skillName) continue;
    if (new RegExp(`\\b${escapeRegex(role)}\\b`).test(content)) hits.push({ role, owner });
  }
  return hits;
}

module.exports = { leakRefs, GENERIC_NON_PRODUCT_PAIR_SKILLS, crossSkillRoleRefs };
