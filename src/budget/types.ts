export interface BudgetOptions {
  maxTokens: number;
  charsPerToken?: number;
}

export interface BudgetedContext {
  includedFiles: string[];
  droppedFiles: string[];
  totalTokens: number;
  formattedContext: string;
}
