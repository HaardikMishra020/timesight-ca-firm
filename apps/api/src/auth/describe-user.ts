import type { Pool } from 'pg';

export type WorkspaceMode = 'synthetic' | 'live';

/** Synthetic mode is the local demo: demo sign-in and fixture endpoints are on. Never in production. */
export function workspaceMode(env: NodeJS.ProcessEnv = process.env): WorkspaceMode {
  return env.NODE_ENV !== 'production' && env.DEMO_MODE === 'true' ? 'synthetic' : 'live';
}

/** The signed-in person for the web app: who they are, their roles and whether the data is synthetic. */
export async function describeUser(
  pool: Pool,
  user: { id: string; roles: string[] },
  env: NodeJS.ProcessEnv = process.env,
) {
  const result = await pool.query<{ email: string }>('SELECT email FROM app_users WHERE id=$1', [user.id]);
  return { id: user.id, roles: user.roles, email: result.rows[0]?.email ?? null, mode: workspaceMode(env) };
}
