import type { SearchResult } from './types';

export interface FormatterOptions {
  maxTotalTokens?: number;
  maxTokensPerDoc?: number;
  charsPerToken?: number;
}

// Enterprise Security: Escapes XML special characters
function escapeXml(unsafe: string): string {
  return unsafe.replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      case '\'': return '&apos;';
      case '"': return '&quot;';
      default: return c;
    }
  });
}

export function formatWithCitations(
  results: SearchResult[],
  options: FormatterOptions = {}
): string {
  if (!results || results.length === 0) return '';

  const maxTotalTokens = options.maxTotalTokens ?? 4000;
  const maxTokensPerDoc = options.maxTokensPerDoc ?? 1500;
  const charsPerToken = options.charsPerToken ?? 4;

  let currentTotalTokens = 0;
  const formattedDocs: string[] = [];

  for (const { snippet } of results) {
    if (currentTotalTokens >= maxTotalTokens) break;

    let content = snippet.content;
    let docTokens = snippet.tokenCount;

    if (docTokens > maxTokensPerDoc) {
      const maxChars = maxTokensPerDoc * charsPerToken;
      let truncateIndex = content.lastIndexOf('\n', maxChars);
      
      if (truncateIndex === -1 || truncateIndex < maxChars * 0.5) {
        truncateIndex = maxChars;
      }
      
      content = content.slice(0, truncateIndex).trim();
      
      // Enterprise Fix: Ensure we don't leave an unclosed code block
      const codeBlockCount = (content.match(/```/g) || []).length;
      if (codeBlockCount % 2 !== 0) {
        content += '\n```'; 
      }
      
      content += '\n\n...[TRUNCATED DUE TO LENGTH]';
      docTokens = maxTokensPerDoc;
    }

    // Enterprise Fix: Escape XML characters in metadata and content
    const safeSource = escapeXml(snippet.sourceUrl);
    const safeTitle = escapeXml(snippet.title);
    const safeContent = escapeXml(content);

    const formatted = `<doc source="${safeSource}" title="${safeTitle}" framework="${snippet.framework}" platform="${snippet.platform}">\n${safeContent}\n</doc>`;
    
    formattedDocs.push(formatted);
    currentTotalTokens += docTokens;
  }

  return `<documentation>\n${formattedDocs.join('\n\n')}\n</documentation>`;
}