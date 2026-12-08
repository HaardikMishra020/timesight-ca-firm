import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { createEmployee, listEmployees, updateEmployee } from '../src/admin/admin-reference';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('employee list management (PRD F-3) on PostgreSQL', () => {
  const tag = randomBytes(4).toString('hex');
  const ids = { admin: randomUUID(), owner: randomUUID() };
  const created: string[] = [];
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await pool.query('INSERT INTO app_users(id,email) VALUES ($1,$2),($3,$4)', [
      ids.admin,
      `${ids.admin}@example.test`,
      ids.owner,
      `${ids.owner}@example.test`,
    ]);
    await pool.query("INSERT INTO app_user_roles(user_id,role) VALUES ($1,'admin'),($2,'owner')", [
      ids.admin,
      ids.owner,
    ]);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query('DELETE FROM entity_audit_log WHERE entity_id=ANY($1::uuid[])', [created]);
    await pool.query('DELETE FROM employees WHERE id=ANY($1::uuid[])', [created]);
    await pool.query('DELETE FROM app_user_roles WHERE user_id=ANY($1::uuid[])', [[ids.admin, ids.owner]]);
    await pool.query('DELETE FROM app_users WHERE id=ANY($1::uuid[])', [[ids.admin, ids.owner]]);
    await pool.end();
  });

  test('an Admin adds, renames, re-addresses and deactivates employees, with audit', async () => {
    const riya = (await createEmployee(pool, ids.admin, {
      name: `Riya ${tag}`,
      email: `Riya.${tag}@Firm.Example`,
    })) as { id: string; email: string; active: boolean };
    created.push(riya.id);
    expect(riya).toMatchObject({ email: `riya.${tag}@firm.example`, active: true });

    // Addresses are unique in any case, so one sender can never map to two people.
    await expect(
      createEmployee(pool, ids.admin, { name: 'Someone else', email: `RIYA.${tag}@firm.example` }),
    ).rejects.toMatchObject({ code: 'EMAIL_TAKEN' });

    const aman = (await createEmployee(pool, ids.admin, {
      name: `Aman ${tag}`,
      email: `aman.${tag}@firm.example`,
    })) as {
      id: string;
    };
    created.push(aman.id);
    await expect(updateEmployee(pool, ids.admin, aman.id, { email: riya.email })).rejects.toMatchObject({
      code: 'EMAIL_TAKEN',
    });

    await updateEmployee(pool, ids.admin, riya.id, {
      name: `Riya Shah ${tag}`,
      email: `riya.shah.${tag}@firm.example`,
    });
    const off = await updateEmployee(pool, ids.admin, riya.id, { active: false });
    expect(off).toMatchObject({ name: `Riya Shah ${tag}`, email: `riya.shah.${tag}@firm.example`, active: false });

    // The Gmail sender check reads only active employees, so her new mail is no longer fetched.
    const sender = await pool.query('SELECT id FROM employees WHERE lower(email)=lower($1) AND active=true', [
      `riya.shah.${tag}@firm.example`,
    ]);
    expect(sender.rowCount).toBe(0);
    const listed = (await listEmployees(pool)).filter((row: { id: string }) => created.includes(row.id));
    expect(listed.map((row: { id: string; active: boolean }) => [row.id, row.active])).toEqual([
      [aman.id, true],
      [riya.id, false],
    ]);

    const audit = await pool.query(
      `SELECT action,before_json->>'active' AS before,after_json->>'active' AS after FROM entity_audit_log
       WHERE entity_type='employee' AND entity_id=$1 ORDER BY created_at,id`,
      [riya.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['create', 'update', 'update']);
    expect(audit.rows.at(-1)).toMatchObject({ before: 'true', after: 'false' });
  });

  test('only an Admin can change the list', async () => {
    await expect(
      createEmployee(pool, ids.owner, { name: 'Not allowed', email: `owner-try.${tag}@firm.example` }),
    ).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
    await expect(updateEmployee(pool, ids.admin, randomUUID(), { active: false })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
