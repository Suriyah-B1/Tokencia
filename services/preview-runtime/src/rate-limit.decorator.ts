import { SetMetadata } from '@nestjs/common';

export const RATE_LIMIT_KEY = 'rate_limit_bucket';

export const RateLimit = (bucket: string) => SetMetadata(RATE_LIMIT_KEY, bucket);