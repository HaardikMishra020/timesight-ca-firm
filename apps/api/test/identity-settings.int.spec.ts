import { randomUUID } from 'node:crypto';
import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import { Pool } from 'pg';
import { AuthController } from '../src/auth/auth.controller';
import { AuthGuard, AuthenticatedRequest } from '../src/auth/auth.guard';
import { bindGoogleUser } from '../src/auth/bind-google-user';
import { GoogleSignInService } from '../src/auth/google-signin.service';
import { signSession } from '../src/auth/session';
import { DatabaseService } from '../src/database/database.module';
import { DemoController } from '../src/demo.controller';
import { SettingsController } from '../src/settings/settings.controller';

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;

integration('identity, roles and firm settings on PostgreSQL', () => {
  const secret = 'integration-session-secret-at-least-32-characters';
  const ids = { owner: randomUUID(), admin: randomUUID(), both: randomUUID(), inactive: randomUUID() };
  const email = (id: string) => `${id}@example.test`;
  const patch = { financialYearStartMonth: 7, timezone: 'Asia/Kolkata', confidenceThreshold: 0.85 };
  let pool: Pool;
  let database: DatabaseService;
  let guard: AuthGuard;
  let settings: SettingsController;
  let original: { financial_year_start_month: number; timezone: string; confidence_threshold: string };
  const priorSecret = process.env.SESSION_SECRET;
  const priorDemoMode = process.env.DEMO_MODE;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    database = { pool } as DatabaseService;
    guard = new AuthGuard(new Reflector(), database);
    settings = new SettingsController(database);
    process.env.SESSION_SECRET = secret;
    process.env.DEMO_MODE = 'false';
    original = (
      await pool.query<typeof original>(
        'SELECT financial_year_start_month,timezone,confidence_threshold FROM firm_settings WHERE id = true',
      )
    ).rows[0]!;
    for (const [kind, id] of Object.entries(ids)) {
      await pool.query('INSERT INTO app_users(id,email,active) VALUES ($1,$2,$3)', [
        id,
        email(id),
        kind !== 'inactive',
      ]);
    }
    for (const [role, id] of [
      ['owner', ids.owner],
      ['admin', ids.admin],
      ['owner', ids.both],
      ['admin', ids.both],
      ['admin', ids.inactive],
    ])
      await pool.query('INSERT INTO app_user_roles(user_id,role) VALUES ($1,$2)', [id, role]);
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        'UPDATE firm_settings SET financial_year_start_month=$1,timezone=$2,confidence_threshold=$3 WHERE id=true',
        [original.financial_year_start_month, original.timezone, original.confidence_threshold],
      );
      await pool.query('DELETE FROM entity_audit_log WHERE changed_by_id = ANY($1::uuid[])', [Object.values(ids)]);
      await pool.query('DELETE FROM app_user_roles WHERE user_id = ANY($1::uuid[])', [Object.values(ids)]);
      await pool.query('DELETE FROM app_users WHERE id = ANY($1::uuid[])', [Object.values(ids)]);
      await pool.end();
    }
    if (priorSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = priorSecret;
    if (priorDemoMode === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = priorDemoMode;
  });

  function context(handler: object, id?: string) {
    const request = { cookies: id ? { timesight_session: signSession(id, secret) } : {} } as AuthenticatedRequest;
    const execution = {
      getHandler: () => handler,
      getClass: () => SettingsController,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return { request, execution };
  }

  test('binds only approved active users to an immutable subject', async () => {
    expect(
      await bindGoogleUser(pool, { sub: 'subject-one', email: email(ids.owner).toUpperCase(), emailVerified: true }),
    ).toBe(ids.owner);
    expect(await bindGoogleUser(pool, { sub: 'subject-one', email: email(ids.owner), emailVerified: true })).toBe(
      ids.owner,
    );
    for (const identity of [
      { sub: 'subject-two', email: email(ids.owner), emailVerified: true },
      { sub: 'inactive', email: email(ids.inactive), emailVerified: true },
      { sub: 'unlisted', email: 'unlisted@example.test', emailVerified: true },
    ])
      await expect(bindGoogleUser(pool, identity)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      (await pool.query<{ google_sub: string }>('SELECT google_sub FROM app_users WHERE id=$1', [ids.owner])).rows[0]
        ?.google_sub,
    ).toBe('subject-one');
  });

  test('rejects unauthenticated and inactive sessions', async () => {
    await expect(guard.canActivate(context(settings.get).execution)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(guard.canActivate(context(settings.get, ids.inactive).execution)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  test('Owner reads but cannot write; Admin and dual membership write with audit', async () => {
    expect(await guard.canActivate(context(settings.get, ids.owner).execution)).toBe(true);
    await expect(guard.canActivate(context(settings.update, ids.owner).execution)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    for (const id of [ids.admin, ids.both]) {
      const { request, execution } = context(settings.update, id);
      expect(await guard.canActivate(execution)).toBe(true);
      expect(await settings.update(patch, request)).toMatchObject({
        timezone: patch.timezone,
        financial_year_start_month: 7,
      });
    }
    const dual = context(settings.get, ids.both);
    await guard.canActivate(dual.execution);
    expect(dual.request.user?.roles).toEqual(expect.arrayContaining(['owner', 'admin']));
    const audit = await pool.query<{ actor_type: string; changed_by_id: string; after_json: object }>(
      'SELECT actor_type,changed_by_id,after_json FROM entity_audit_log WHERE changed_by_id=$1 ORDER BY created_at DESC LIMIT 1',
      [ids.admin],
    );
    expect(audit.rows[0]).toMatchObject({ actor_type: 'user', changed_by_id: ids.admin });
    expect(Object.keys(audit.rows[0]?.after_json ?? {}).sort()).toEqual(
      ['confidence_threshold', 'financial_year_start_month', 'timezone'].sort(),
    );
  });

  test('invalid settings payload creates no audit and exposes no submitted secret', async () => {
    const { request, execution } = context(settings.update, ids.admin);
    await guard.canActivate(execution);
    const count = async () =>
      (
        await pool.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM entity_audit_log WHERE changed_by_id=$1',
          [ids.admin],
        )
      ).rows[0]?.count;
    const before = await count();
    await expect(settings.update({ ...patch, secret: 'must-not-appear' }, request)).rejects.toThrow();
    expect(await count()).toBe(before);
    expect(
      JSON.stringify(
        (await pool.query('SELECT after_json FROM entity_audit_log WHERE changed_by_id=$1', [ids.admin])).rows,
      ),
    ).not.toContain('must-not-appear');
  });

  test('demo routes remain disabled without demo mode', async () => {
    await expect(
      new AuthController({} as GoogleSignInService, database).demo({} as FastifyReply),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(new DemoController(database).create({})).rejects.toBeInstanceOf(ForbiddenException);
  });
});
