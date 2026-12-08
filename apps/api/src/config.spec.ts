import { loadConfig } from './config';

describe('runtime configuration', () => {
  test('uses explicit firm defaults', () => {
    expect(loadConfig({})).toMatchObject({ FIRM_TIMEZONE: 'Asia/Kolkata', FINANCIAL_YEAR_START_MONTH: 4 });
  });
  test('rejects missing database in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow('DATABASE_URL');
  });
  test('rejects invalid timezone', () => {
    expect(() => loadConfig({ FIRM_TIMEZONE: 'Mars/Base' })).toThrow('FIRM_TIMEZONE');
  });
  test('rejects demo mode without a session secret', () => {
    expect(() => loadConfig({ DEMO_MODE: 'true' })).toThrow('SESSION_SECRET');
  });
  test('never permits demo mode in production', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://localhost/test',
        DEMO_MODE: 'true',
        SESSION_SECRET: 'a'.repeat(32),
      }),
    ).toThrow('DEMO_MODE');
  });
});
