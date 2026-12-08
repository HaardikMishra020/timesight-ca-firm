import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { DatabaseService } from '../database/database.module';
import { PUBLIC_ROUTE, REQUIRED_ROLE } from './auth.decorator';
import { verifySession } from './session';

export type AuthenticatedRequest = FastifyRequest & { user?: { id: string; roles: string[] } };

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly database: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const session = verifySession(request.cookies?.timesight_session, process.env.SESSION_SECRET ?? '');
    if (!session) throw new UnauthorizedException();
    const result = await this.database.pool.query<{ id: string; active: boolean; role: string | null }>(
      `SELECT u.id,u.active,ur.role FROM app_users u
       LEFT JOIN app_user_roles ur ON ur.user_id = u.id WHERE u.id = $1`,
      [session.userId],
    );
    if (!result.rowCount || !result.rows[0]?.active) throw new UnauthorizedException();
    const roles = result.rows.flatMap((row) => (row.role ? [row.role] : []));
    if (roles.length === 0) throw new UnauthorizedException();
    const role = this.reflector.getAllAndOverride<'owner' | 'admin'>(REQUIRED_ROLE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (role && !roles.includes(role)) throw new ForbiddenException();
    request.user = { id: session.userId, roles };
    return true;
  }
}
