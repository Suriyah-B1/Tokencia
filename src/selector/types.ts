export interface SelectorInput {
  task: string;
  maxFiles: number;
  maxTokens?: number;
}

export interface RankedFile {
  path: string;
  score: number;
  reason: string;
}
