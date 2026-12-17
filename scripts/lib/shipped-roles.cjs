const path = require('node:path');

const SHIPPED_ROLES = {
  'debug-explorer': { skill: 'debug', tier: 'mid' },
  'debug-fixer': { skill: 'debug', tier: 'mid' },
  'debug-runner': { skill: 'debug', tier: 'mid' },
  'debug-verifier': { skill: 'debug', tier: 'high' },
  'pdca-checker': { skill: 'pdca', tier: 'high' },
  'pdca-coder': { skill: 'pdca', tier: 'mid' },
  'pdca-coordinator': { skill: 'pdca', tier: 'high' },
  'pdca-ep-reviewer': { skill: 'pdca', tier: 'high' },
  'pdca-explorer': { skill: 'pdca', tier: 'mid' },
  'pdca-librarian': { skill: 'pdca', tier: 'mid' },
};

function shippedSkillPath(roleName, productRoot) {
  return path.join(productRoot, 'skills', SHIPPED_ROLES[roleName].skill, 'SKILL.md');
}

module.exports = { SHIPPED_ROLES, shippedSkillPath };
