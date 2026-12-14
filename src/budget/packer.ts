import type { RankedFile } from '../selector/types';
import type { BudgetOptions, BudgetedContext } from './types';

export function packContext(
  rankedFiles: RankedFile[],
  readFileFn: (path: string) => string,
  options: BudgetOptions,
): BudgetedContext {
  const charsPerToken = options.charsPerToken ?? 4;
  const includedFiles: string[] = [];
  const droppedFiles: string[] = [];
  let formattedContext = '';
  let totalTokens = 0;

  rankedFiles.forEach((file) => {
    const content = readFileFn(file.path);
    const fileContext = `--- File: ${file.path} ---\n${content}\n`;
    const fileTokens = Math.ceil(fileContext.length / charsPerToken);

    if (totalTokens + fileTokens > options.maxTokens) {
      droppedFiles.push(file.path);
      return;
    }

    formattedContext += fileContext;
    totalTokens += fileTokens;
    includedFiles.push(file.path);
  });

  return {
    includedFiles,
    droppedFiles,
    totalTokens,
    formattedContext,
  };
}
