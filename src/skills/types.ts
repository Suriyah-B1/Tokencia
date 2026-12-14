export interface Skill {
  id: string;
  version: string;
  name: string;
  description: string;
  tags: string[];
  content: string;
}

export interface SkillMatch {
  skill: Skill;
  score: number;
}

export interface SkillRegistryOptions {
  minScore?: number;
  weights?: {
    tag: number;
    name: number;
    description: number;
  };
}

export interface SkillRegistryApi {
  getSkillsForTask(task: string, limit?: number): Skill[];
  injectSkills(skills: Skill[]): string;
}