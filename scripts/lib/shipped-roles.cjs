const path = require('node:path');

const SHIPPED_ROLES = {
  consultant: { source: 'product', tier: 'high' },
  coordinator: {
    source: 'product',
    tier: 'high',
    mode: 'write',
    tools: ['workflow', 'forum-read', 'forum-write', 'sandbox', 'url-read', 'env'],
  },
  librarian: { source: 'product', tier: 'mid', mode: 'read', tools: ['url-read'] },
  explorer: { skill: 'development-pipeline', tier: 'mid' },
  coder: { skill: 'development-pipeline', tier: 'mid' },
  reviewer: { skill: 'development-pipeline', tier: 'high' },
};

function shippedRolePath(roleName, productRoot) {
  const entry = SHIPPED_ROLES[roleName];
  const dir = entry.source === 'product' ? 'roles' : path.join('skills', entry.skill, 'roles');
  return path.join(productRoot, dir, `${roleName}.md`);
}

module.exports = { SHIPPED_ROLES, shippedRolePath };
