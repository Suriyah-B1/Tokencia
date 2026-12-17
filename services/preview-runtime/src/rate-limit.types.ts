export interface RateLimitDecision {
  allowed: boolean;
  bucket: string;
  limit: number;
  remaining: number;
  /** Unix epoch seconds when the current window resets */
  resetAt: number;
}