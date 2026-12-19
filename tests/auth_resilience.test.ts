import { describe, expect, test } from 'bun:test';
import {
  clearGlobalSupabaseOverload,
  formatFriendlyAuthError,
  isGlobalSupabaseOverloaded,
  isSupabaseConnectivityError,
  isTransientSupabaseError,
  runSupabaseRead,
} from '../src/lib/supabaseResilience';

describe('Auth resilience & connectivity error handling', () => {
  test('detects Cloudflare 522, HTML error pages, and timeouts as connectivity failures', () => {
    expect(isSupabaseConnectivityError({ status: 522, message: 'Connection timed out' })).toBe(true);
    expect(isSupabaseConnectivityError({ status: 524, message: 'Origin timeout' })).toBe(true);
    expect(
      isSupabaseConnectivityError({
        status: 544,
        code: 'DatabaseTimeout',
        message: 'The connection to the database timed out',
      })
    ).toBe(true);
    expect(
      isSupabaseConnectivityError({
        status: 429,
        code: 'SlowDown',
        message: 'Too many connections issued to the database',
      })
    ).toBe(true);
    expect(
      isSupabaseConnectivityError({
        message: '<!DOCTYPE html><title>supabase.co | 522: Connection timed out</title>',
      })
    ).toBe(true);
    expect(
      isSupabaseConnectivityError({ name: 'AbortError', message: 'Supabase request timed out after 12000ms' })
    ).toBe(true);
    expect(isSupabaseConnectivityError({ message: "JSON Parse error: Unexpected token '<'" })).toBe(true);
    expect(isTransientSupabaseError({ status: 522, message: '522: Connection timed out' })).toBe(true);
  });

  test('does not classify normal credential or validation errors as connectivity failures', () => {
    expect(isSupabaseConnectivityError({ status: 400, message: 'Invalid login credentials' })).toBe(false);
    expect(isSupabaseConnectivityError({ status: 422, message: 'User already registered' })).toBe(false);
    expect(isSupabaseConnectivityError({ status: 400, message: 'Email not confirmed' })).toBe(false);
  });

  test('formats friendly auth errors cleanly for login and signup', () => {
    expect(
      formatFriendlyAuthError({ status: 522, message: '<!DOCTYPE html>522' }, 'login')
    ).toContain('temporarily unreachable');
    expect(
      formatFriendlyAuthError({ status: 522, message: 'Connection timed out' }, 'signup')
    ).toContain('temporarily unreachable');
    expect(
      formatFriendlyAuthError(
        { status: 429, message: 'Too many connections issued to the database' },
        'login'
      )
    ).toContain('temporarily busy');
    expect(
      formatFriendlyAuthError({ message: 'Invalid login credentials' }, 'login')
    ).toBe('Incorrect username or password. Please check and try again.');
    expect(
      formatFriendlyAuthError({ message: 'Email not confirmed' }, 'login')
    ).toContain('confirm your email');
    expect(
      formatFriendlyAuthError({ message: 'User already registered' }, 'signup', {
        isEmailFreeSignup: true,
        cleanUsername: 'dex',
      })
    ).toBe('@dex is already taken. Please choose another username.');
  });

  test('trips global overload cooldown immediately on 429 too_many_connections without retry storm', async () => {
    clearGlobalSupabaseOverload();
    let calls = 0;
    const first = await runSupabaseRead(
      `overload_first_${Date.now()}`,
      async () => {
        calls++;
        return {
          data: null,
          error: {
            name: 'PostgrestError',
            message: 'Too many connections issued to the database',
            code: 'too_many_connections',
            details: '',
            hint: '',
          } as any,
        };
      },
      { maxRetries: 2 }
    );
    expect(calls).toBe(1);
    expect(first.error).not.toBeNull();
    expect(isGlobalSupabaseOverloaded()).toBe(true);

    let secondCalls = 0;
    await runSupabaseRead(
      `overload_second_${Date.now()}`,
      async () => {
        secondCalls++;
        return { data: [{ id: '1' }], error: null };
      }
    );
    expect(secondCalls).toBe(0);
    clearGlobalSupabaseOverload();
  });
});
