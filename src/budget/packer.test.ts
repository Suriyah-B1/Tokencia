import { describe, it, expect, vi } from 'vitest';
import { packContext } from './packer';
import type { RankedFile } from '../selector/types';

describe('packContext', () => {
  const mockFiles: RankedFile[] = [
    { path: 'file1.ts', score: 100, reason: 'top match' },
    { path: 'file2.ts', score: 90, reason: 'second match' },
  ];

  it('packs all files if under the token limit', () => {
    const readFileFn = vi.fn(() => 'content');
    const result = packContext(mockFiles, readFileFn, { maxTokens: 100 });
    
    expect(result.includedFiles).toEqual(['file1.ts', 'file2.ts']);
    expect(result.droppedFiles).toEqual([]);
    expect(result.totalTokens).toBeGreaterThan(0);
    expect(result.formattedContext).toContain('--- File: file1.ts ---');
  });

  it('drops files that exceed the maxTokens limit', () => {
    // 100 'a's plus the formatted headers will be ~123 chars (approx 31 tokens)
    const readFileFn = vi.fn(() => 'a'.repeat(100)); 
    
    // maxTokens is 40. File 1 (31 tokens) fits. File 2 would make it 62, so it drops.
    const result = packContext(mockFiles, readFileFn, { maxTokens: 40 });
    
    expect(result.includedFiles).toEqual(['file1.ts']); 
    expect(result.droppedFiles).toEqual(['file2.ts']);
  });

  it('respects custom charsPerToken', () => {
    const readFileFn = vi.fn(() => 'a'.repeat(100)); 
    
    // With charsPerToken = 10, ~123 chars is approx 13 tokens per file.
    // Both files (26 tokens total) should fit within 40.
    const result = packContext(mockFiles, readFileFn, { maxTokens: 40, charsPerToken: 10 });
    
    expect(result.includedFiles).toEqual(['file1.ts', 'file2.ts']);
    expect(result.totalTokens).toBeLessThan(40);
  });

  it('returns empty structures for empty input', () => {
    const readFileFn = vi.fn();
    const result = packContext([], readFileFn, { maxTokens: 100 });
    
    expect(result.includedFiles).toEqual([]);
    expect(result.droppedFiles).toEqual([]);
    expect(result.totalTokens).toBe(0);
    expect(result.formattedContext).toBe('');
    expect(readFileFn).not.toHaveBeenCalled();
  });
});