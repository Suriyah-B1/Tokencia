import { z } from 'zod';
import { AppError } from './errors';

const MAX_PARSE_BYTES = 1024 * 1024;          // 1 MB — reject before JSON.parse
const MAX_FILES = 10;                          // model can propose at most 10 files
const MAX_RATIONALE_LENGTH = 2000;             // chars

const patchProposalSchema = z.object({
  files: z.record(z.string(), z.string()),
  rationale: z.string().optional(),
});

export interface ParsedPatchProposal {
  files: Record<string, string>;
  rationale?: string;
}

/**
 * Parses and validates the model's JSON output.
 * Enforces size limits before JSON.parse so a malicious or buggy model response
 * cannot cause unbounded memory use.
 */
export function parsePatchProposal(raw: string): ParsedPatchProposal {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AppError('LLM_INVALID_OUTPUT', 502, 'LLM returned empty output', false);
  }

  if (Buffer.byteLength(raw, 'utf8') > MAX_PARSE_BYTES) {
    throw new AppError(
      'LLM_INVALID_OUTPUT',
      502,
      `LLM response exceeds ${MAX_PARSE_BYTES} byte parse limit`,
      false,
    );
  }

  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e: any) {
    throw new AppError(
      'LLM_INVALID_OUTPUT',
      502,
      `LLM returned invalid JSON: ${String(e?.message || e).slice(0, 300)}`,
      false,
    );
  }

  const safe = patchProposalSchema.safeParse(parsed);
  if (!safe.success) {
    throw new AppError('LLM_INVALID_OUTPUT', 502, 'LLM response did not match the required schema', false);
  }

  const { files, rationale } = safe.data;
  const entries = Object.entries(files);

  if (entries.length > MAX_FILES) {
    throw new AppError(
      'LLM_INVALID_OUTPUT',
      502,
      `LLM proposed ${entries.length} files; maximum is ${MAX_FILES}`,
      false,
    );
  }

  for (const [path, content] of entries) {
    if (!path || path.length > 512) {
      throw new AppError('LLM_INVALID_OUTPUT', 502, 'LLM proposed a file with an invalid path length', false);
    }
    if (typeof content !== 'string') {
      throw new AppError('LLM_INVALID_OUTPUT', 502, `LLM proposed non-string content for ${path}`, false);
    }
  }

  const trimmedRationale =
    rationale !== undefined && rationale.length > MAX_RATIONALE_LENGTH
      ? `${rationale.slice(0, MAX_RATIONALE_LENGTH)}…`
      : rationale;

  return { files, rationale: trimmedRationale };
}