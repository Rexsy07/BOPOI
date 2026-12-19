import { z } from 'zod';

const clientEnvSchema = z.object({
  VITE_SUPABASE_URL: z
    .string()
    .trim()
    .url()
    .refine((u) => (u.startsWith('https://') || u.startsWith('http://')) && !u.includes('your-project-ref'))
    .optional()
    .or(z.literal('')),
  VITE_SUPABASE_ANON_KEY: z
    .string()
    .trim()
    .min(20)
    .refine((k) => !k.includes('your-supabase-anon'))
    .optional()
    .or(z.literal('')),
  VITE_APP_URL: z
    .string()
    .trim()
    .url()
    .optional()
    .or(z.literal('')),
});

function parseClientEnv() {
  const rawUrl = ((import.meta.env.VITE_SUPABASE_URL as string | undefined) || '').trim();
  const rawAnonKey = ((import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) || '').trim();
  const rawAppUrl = ((import.meta.env.VITE_APP_URL as string | undefined) || '').trim();

  const result = clientEnvSchema.safeParse({
    VITE_SUPABASE_URL: rawUrl,
    VITE_SUPABASE_ANON_KEY: rawAnonKey,
    VITE_APP_URL: rawAppUrl,
  });

  if (!result.success) {
    return {
      supabaseUrl: '',
      supabaseAnonKey: '',
      appUrl: '',
      isSupabaseConfigured: false,
    };
  }

  const supabaseUrl = (result.data.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const supabaseAnonKey = result.data.VITE_SUPABASE_ANON_KEY || '';
  const appUrl = (result.data.VITE_APP_URL || '').replace(/\/+$/, '');

  return {
    supabaseUrl,
    supabaseAnonKey,
    appUrl,
    isSupabaseConfigured: Boolean(supabaseUrl && supabaseAnonKey),
  };
}

export const clientEnv = parseClientEnv();
