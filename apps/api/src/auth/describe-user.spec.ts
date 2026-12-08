import type { Pool } from 'pg';
import { describeUser, workspaceMode } from './describe-user';

describe('signed-in user and workspace mode', () => {
  test('synthetic only with DEMO_MODE=true outside production', () => {
    expect(workspaceMode({ NODE_ENV: 'development', DEMO_MODE: 'true' })).toBe('synthetic');
    expect(workspaceMode({ NODE_ENV: 'development', DEMO_MODE: 'false' })).toBe('live');
    expect(workspaceMode({ NODE_ENV: 'development' })).toBe('live');
    expect(workspaceMode({ NODE_ENV: 'production', DEMO_MODE: 'true' })).toBe('live');
  });

  test('returns the email and roles, and nothing else from the user row', async () => {
    const queries: unknown[][] = [];
    const pool = {
      query: async (...args: unknown[]) => {
        queries.push(args);
        return { rows: [{ email: 'admin@example.test' }] };
      },
    } as unknown as Pool;
    await expect(describeUser(pool, { id: 'u1', roles: ['admin'] }, { DEMO_MODE: 'true' })).resolves.toEqual({
      id: 'u1',
      roles: ['admin'],
      email: 'admin@example.test',
      mode: 'synthetic',
    });
    expect(queries[0]![1]).toEqual(['u1']);
  });
});
