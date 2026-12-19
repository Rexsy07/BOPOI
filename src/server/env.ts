import { z } from 'zod';
import { logServerInfo, logServerWarn } from './logger.js';

const optionalNonEmpty = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const httpUrlSchema = z
  .string()
  .trim()
  .url('Must be a valid http(s) URL')
  .refine((u) => u.startsWith('https://') || u.startsWith('http://'), {
    message: 'URL must start with https:// or http://',
  })
  .refine((u) => !u.includes('your-project-ref'), {
    message: 'Placeholder Supabase URL detected; configure a real project URL',
  });

const rawServerEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    SUPABASE_URL: optionalNonEmpty.refine(
      (v) => !v || httpUrlSchema.safeParse(v).success,
      'Invalid SUPABASE_URL / VITE_SUPABASE_URL'
    ),
    SUPABASE_ANON_KEY: optionalNonEmpty.refine(
      (v) => !v || (!v.includes('your-supabase-anon') && v.length >= 20),
      'Invalid SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY'
    ),
    SUPABASE_SERVICE_ROLE_KEY: optionalNonEmpty.refine(
      (v) => !v || (!v.includes('your-supabase-service') && v.length >= 20),
      'Invalid SUPABASE_SERVICE_ROLE_KEY'
    ),
    GEMINI_API_KEY: optionalNonEmpty.refine(
      (v) => !v || (!v.includes('your-gemini-api-key') && v.length >= 10),
      'Invalid GEMINI_API_KEY'
    ),
    KLIPY_API_KEY: optionalNonEmpty,
    UPSTASH_REDIS_REST_URL: optionalNonEmpty.refine(
      (v) => !v || httpUrlSchema.safeParse(v).success,
      'Invalid UPSTASH_REDIS_REST_URL'
    ),
    UPSTASH_REDIS_REST_TOKEN: optionalNonEmpty,
    BOPOI_WEBHOOK_SECRET: optionalNonEmpty,
    STRICT_ENV_VALIDATION: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if ((env.SUPABASE_URL && !env.SUPABASE_ANON_KEY) || (!env.SUPABASE_URL && env.SUPABASE_ANON_KEY)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPABASE_URL'],
        message: 'Both SUPABASE_URL and SUPABASE_ANON_KEY must be set together',
      });
    }
    if (
      (env.UPSTASH_REDIS_REST_URL && !env.UPSTASH_REDIS_REST_TOKEN) ||
      (!env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['UPSTASH_REDIS_REST_URL'],
        message: 'Both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set together',
      });
    }
  });

export type ValidatedServerEnv = z.infer<typeof rawServerEnvSchema>;

export class StartupEnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupEnvError';
  }
}

let cachedEnv: ValidatedServerEnv | null = null;

function readRawEnv(): Record<string, string | undefined> {
  return {
    NODE_ENV: process.env.NODE_ENV,
    PORT: process.env.PORT,
    SUPABASE_URL: (
      process.env.VITE_SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      process.env.SUPABASE_URL ||
      ''
    ).trim().replace(/\/+$/, '') || undefined,
    SUPABASE_ANON_KEY:
      process.env.VITE_SUPABASE_ANON_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    KLIPY_API_KEY: process.env.KLIPY_API_KEY,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    BOPOI_WEBHOOK_SECRET: process.env.BOPOI_WEBHOOK_SECRET,
    STRICT_ENV_VALIDATION: process.env.STRICT_ENV_VALIDATION,
  };
}

/**
 * Validates all server runtime environment variables using Zod.
 * Immediately throws on malformed/partial configuration or when strict mode
 * is active (`STRICT_ENV_VALIDATION=true`) with missing required keys.
 */
export function validateServerEnv(options?: { strict?: boolean; forceRefresh?: boolean }): ValidatedServerEnv {
  if (cachedEnv && !options?.forceRefresh && !options?.strict) {
    return cachedEnv;
  }

  const parsed = rawServerEnvSchema.safeParse(readRawEnv());
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new StartupEnvError(`Server environment validation failed: ${details}`);
  }

  const strictMode = Boolean(
    options?.strict || parsed.data.STRICT_ENV_VALIDATION === 'true'
  );

  const missingCore: string[] = [];
  if (!parsed.data.SUPABASE_URL) missingCore.push('VITE_SUPABASE_URL');
  if (!parsed.data.SUPABASE_ANON_KEY) missingCore.push('VITE_SUPABASE_ANON_KEY');
  if (!parsed.data.SUPABASE_SERVICE_ROLE_KEY) missingCore.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!parsed.data.GEMINI_API_KEY) missingCore.push('GEMINI_API_KEY');

  if (strictMode && missingCore.length > 0) {
    throw new StartupEnvError(
      `Missing required production environment variables: ${missingCore.join(', ')}`
    );
  }

  if (missingCore.length > 0 && !cachedEnv) {
    logServerWarn(
      'env',
      `Running with optional services degraded; unconfigured variables: ${missingCore.join(', ')}`
    );
  } else if (!cachedEnv) {
    logServerInfo('env', 'All core Supabase & Gemini environment variables validated');
  }

  cachedEnv = parsed.data;
  return parsed.data;
}

export function getServerEnv(): ValidatedServerEnv {
  return validateServerEnv();
}
