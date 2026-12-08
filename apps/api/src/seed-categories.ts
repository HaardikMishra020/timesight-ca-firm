import { Pool } from 'pg';
import { seedDefaultCategories } from './categories/default-categories';

/** Adds the PRD Appendix A starter categories that do not exist yet. Safe to re-run. */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await seedDefaultCategories(pool);
    process.stdout.write(`Default categories: ${result.created} created, ${result.total - result.created} existing\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`Category seed failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 1;
});
