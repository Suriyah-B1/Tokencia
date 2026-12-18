export class AppError extends Error {
  public readonly meta: unknown;

  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    public readonly retryable = false,
    public readonly details?: unknown
  ) {
    super(message);
    this.meta = details;
  }
}