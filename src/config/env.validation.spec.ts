import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import * as Joi from 'joi';
import { envValidationSchema } from './env.validation';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(name) && !/\.(spec|e2e-spec)\.ts$/.test(name)
      ? [path]
      : [];
  });
}

describe('env validation schema', () => {
  const schemaKeys = new Set(Object.keys(envValidationSchema.describe().keys));
  const envExample = readFileSync(
    join(__dirname, '../../.env.example'),
    'utf8',
  );

  it('covers every process.env.X read in src/', () => {
    const missing = new Set<string>();
    for (const file of sourceFiles(join(__dirname, '..'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(
        /process\.env(?:\.|\[\s*['"])([A-Z][A-Z0-9_]*)/g,
      )) {
        if (!schemaKeys.has(m[1])) missing.add(`${m[1]} (${file})`);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it('covers variables read through helpers with dynamic names', () => {
    const missing = new Set<string>();
    for (const file of sourceFiles(join(__dirname, '..'))) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(
        /\b(?:envInt|num)\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g,
      )) {
        if (!schemaKeys.has(m[1])) missing.add(m[1]);
      }
    }
    expect([...missing]).toEqual([]);
  });

  it('documents the tuning variables in .env.example', () => {
    for (const key of [
      'HOST',
      'TRUST_PROXY',
      'SETTLEMENT_DRAIN_TIMEOUT_MS',
      'STELLAR_TRY_AGAIN_MAX_ATTEMPTS',
      'STELLAR_TRY_AGAIN_BASE_DELAY_MS',
      'STELLAR_POLL_ATTEMPTS',
      'STELLAR_POLL_SLEEP_STRATEGY',
      'WAGER_RECONCILE_MIN_AGE_SECONDS',
      'WAGER_RECONCILE_MAX_ATTEMPTS',
      'WAGER_RECONCILE_BASE_DELAY_SECONDS',
      'LYRIC_TOKEN_DECIMALS',
      'METRICS_IP_ALLOWLIST',
      'METRICS_BASIC_AUTH',
      'THROTTLE_LIMIT',
      'WS_ALLOW_NO_ORIGIN',
      'JWT_ISSUER',
      'JWT_AUDIENCE',
      'JWT_SECRET_PREVIOUS',
    ]) {
      expect(envExample).toContain(key);
    }
  });

  it('accepts a comma-separated frontend origin list and explicit no-origin policy', () => {
    const result = envValidationSchema.validate({
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret',
      DATABASE_URL: 'postgres://user:password@localhost:5432/test',
      FRONTEND_URL: 'https://app.example.com, https://admin.example.com',
      WS_ALLOW_NO_ORIGIN: false,
    }) as Joi.ValidationResult<{ WS_ALLOW_NO_ORIGIN?: boolean }>;

    if (result.error) {
      throw result.error;
    }
    expect(result.value.WS_ALLOW_NO_ORIGIN).toBe(false);
  });

  it('documents DAILY_CHALLENGE_SALT in .env.example', () => {
    expect(envExample).toContain('DAILY_CHALLENGE_SALT');
  });

  it('validates local configuration with the documented DAILY_CHALLENGE_SALT default', () => {
    const result = envValidationSchema.validate({
      NODE_ENV: 'development',
      JWT_SECRET: 'test-secret',
      DATABASE_URL: 'postgres://user:password@localhost:5432/test',
    }) as Joi.ValidationResult<{ DAILY_CHALLENGE_SALT?: string }>;

    expect(result.error).toBeUndefined();
    expect(result.value.DAILY_CHALLENGE_SALT).toBeTruthy();
  });

  describe('HTTP timeout validation', () => {
    const baseEnv = {
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret',
      DATABASE_URL: 'postgres://user:password@localhost:5432/test',
    };

    it('rejects a zero request timeout', () => {
      const result = envValidationSchema.validate({
        ...baseEnv,
        HTTP_REQUEST_TIMEOUT_MS: 0,
      });
      expect(result.error).toBeDefined();
    });

    it('rejects a zero headers timeout', () => {
      const result = envValidationSchema.validate({
        ...baseEnv,
        HTTP_HEADERS_TIMEOUT_MS: 0,
      });
      expect(result.error).toBeDefined();
    });

    it('rejects headers timeout greater than request timeout', () => {
      const result = envValidationSchema.validate({
        ...baseEnv,
        HTTP_REQUEST_TIMEOUT_MS: 10000,
        HTTP_HEADERS_TIMEOUT_MS: 20000,
      });
      expect(result.error).toBeDefined();
    });

    it('accepts valid custom durations unchanged', () => {
      const result = envValidationSchema.validate({
        ...baseEnv,
        HTTP_REQUEST_TIMEOUT_MS: 45000,
        HTTP_HEADERS_TIMEOUT_MS: 15000,
        HTTP_KEEP_ALIVE_TIMEOUT_MS: 70000,
      }) as Joi.ValidationResult<{
        HTTP_REQUEST_TIMEOUT_MS?: number;
        HTTP_HEADERS_TIMEOUT_MS?: number;
        HTTP_KEEP_ALIVE_TIMEOUT_MS?: number;
      }>;

      expect(result.error).toBeUndefined();
      expect(result.value.HTTP_REQUEST_TIMEOUT_MS).toBe(45000);
      expect(result.value.HTTP_HEADERS_TIMEOUT_MS).toBe(15000);
      expect(result.value.HTTP_KEEP_ALIVE_TIMEOUT_MS).toBe(70000);
    });
  });

  describe('production DAILY_CHALLENGE_SALT fixtures', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      JWT_SECRET: 'test-secret',
      DATABASE_URL: 'postgres://user:password@localhost:5432/test',
    };

    it('rejects a missing DAILY_CHALLENGE_SALT', () => {
      const result = envValidationSchema.validate(baseProdEnv);
      expect(result.error).toBeDefined();
      expect(result.error?.message).toContain('DAILY_CHALLENGE_SALT');
    });

    it('rejects a short DAILY_CHALLENGE_SALT (under 16 chars)', () => {
      const result = envValidationSchema.validate({
        ...baseProdEnv,
        DAILY_CHALLENGE_SALT: 'short-salt',
      });
      expect(result.error).toBeDefined();
      expect(result.error?.message).toContain('DAILY_CHALLENGE_SALT');
    });

    it('accepts a valid DAILY_CHALLENGE_SALT', () => {
      const result = envValidationSchema.validate({
        ...baseProdEnv,
        DAILY_CHALLENGE_SALT: 'a-valid-production-salt-value',
      });
      expect(result.error).toBeUndefined();
    });
  });
});
