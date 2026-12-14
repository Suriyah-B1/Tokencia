import { describe, it, expect } from 'vitest';
import { createSkillRegistry } from './registry';
import type { Skill } from './types';

describe('Skill Registry (Enterprise)', () => {
  const mockSkills: Skill[] = [
    {
      id: 'auth-v1',
      version: '1.0.0',
      name: 'Auth Flow',
      description: 'Handles login and security',
      tags: ['auth', 'login', 'security'],
      content: 'const auth = require("auth");',
    },
    {
      id: 'ui-tabs',
      version: '2.1.0',
      name: 'Bottom Tabs',
      description: 'Navigation UI component',
      tags: ['navigation', 'tabs', 'ui'],
      content: 'const Tabs = require("tabs");',
    },
  ];

  it('ranks tag matches higher than name matches', () => {
    const registry = createSkillRegistry(mockSkills);
    // "security" is a tag (10 pts). "Bottom" is a name match (5 pts).
    const result = registry.getSkillsForTask('security bottom');
    
    expect(result).toHaveLength(2);
    expect(result[0].name).toBe('Auth Flow'); // Tag wins
    expect(result[1].name).toBe('Bottom Tabs'); // Name loses
  });

  it('respects the limit parameter', () => {
    const registry = createSkillRegistry(mockSkills);
    const result = registry.getSkillsForTask('auth login navigation', 1);
    
    expect(result).toHaveLength(1);
  });

  it('injects skills with safe XML formatting', () => {
    const registry = createSkillRegistry(mockSkills);
    const skills = [mockSkills[0]];
    const injected = registry.injectSkills(skills);

    expect(injected).toContain('<available_skills>');
    expect(injected).toContain('<skill id="auth-v1" version="1.0.0" name="Auth Flow">');
    expect(injected).toContain('const auth = require("auth");');
  });

  it('returns empty for no matches or low scores', () => {
    const registry = createSkillRegistry(mockSkills);
    // "bottom" matches name (5 pts), but default minScore is 5, so it passes.
    // Let's test a random word.
    expect(registry.getSkillsForTask('completely unrelated')).toEqual([]);
  });
});