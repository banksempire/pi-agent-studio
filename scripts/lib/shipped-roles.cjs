const path = require('node:path');

const SHIPPED_ROLES = {
  consultant: { source: 'product', tier: 'high' },
  librarian: { source: 'product', tier: 'mid', mode: 'read', tools: ['url-read'] },
  'debug-explorer': { skill: 'debug', tier: 'mid' },
  'debug-fixer': { skill: 'debug', tier: 'mid' },
  'debug-runner': { skill: 'debug', tier: 'mid' },
  'debug-verifier': { skill: 'debug', tier: 'high' },
  'pdca-checker': { skill: 'pdca', tier: 'high' },
  'pdca-coder': { skill: 'pdca', tier: 'mid' },
  'pdca-coordinator': { skill: 'pdca', tier: 'high' },
  'pdca-ep-reviewer': { skill: 'pdca', tier: 'high' },
  'pdca-explorer': { skill: 'pdca', tier: 'mid' },
};

function shippedRolePath(roleName, productRoot) {
  const entry = SHIPPED_ROLES[roleName];
  const dir = entry.source === 'product' ? 'roles' : path.join('skills', entry.skill, 'roles');
  return path.join(productRoot, dir, `${roleName}.md`);
}

module.exports = { SHIPPED_ROLES, shippedRolePath };
