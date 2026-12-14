import type { Skill, SkillMatch, SkillRegistryApi, SkillRegistryOptions } from './types';

const DEFAULT_WEIGHTS = { tag: 10, name: 5, description: 1 };
const DEFAULT_MIN_SCORE = 5;

export function createSkillRegistry(
  skills: Skill[],
  options: SkillRegistryOptions = {}
): SkillRegistryApi {
  const weights = { ...DEFAULT_WEIGHTS, ...options.weights };
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;

  return {
    getSkillsForTask(task: string, limit?: number): Skill[] {
      if (!task || !task.trim()) return [];

      // Tokenize task: lowercase, remove punctuation
      const tokens = task.toLowerCase().replace(/[^\w\s]/g, '').split(/\s+/).filter(Boolean);
      const uniqueTokens = new Set(tokens);

      const matches: SkillMatch[] = [];

      for (const skill of skills) {
        let score = 0;
        const skillName = skill.name.toLowerCase();
        const skillDesc = skill.description.toLowerCase();
        const skillTags = skill.tags.map((t) => t.toLowerCase());

        for (const token of uniqueTokens) {
          // Tag matches (Highest priority)
          if (skillTags.some((tag) => tag.includes(token) || token.includes(tag))) {
            score += weights.tag;
          }
          // Name matches
          if (skillName.includes(token)) {
            score += weights.name;
          }
          // Description matches
          if (skillDesc.includes(token)) {
            score += weights.description;
          }
        }

        if (score >= minScore) {
          matches.push({ skill, score });
        }
      }

      // Sort by score descending, then alphabetically by name for stability
      matches.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.skill.name.localeCompare(b.skill.name);
      });

      const results = matches.map((m) => m.skill);
      return limit ? results.slice(0, limit) : results;
    },

    injectSkills(skills: Skill[]): string {
      if (skills.length === 0) return '';

      // Wrap in XML tags to prevent prompt injection and clearly separate context
      const injected = skills.map(
        (s) => `<skill id="${s.id}" version="${s.version}" name="${s.name}">\n${s.content}\n</skill>`
      );

      return `<available_skills>\n${injected.join('\n\n')}\n</available_skills>`;
    },
  };
}