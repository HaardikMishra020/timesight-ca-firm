import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { GoogleSignInService } from './google-signin.service';
import { AuthenticatedRequest } from './auth.guard';
import { PublicRoute } from './auth.decorator';

const secure = () => process.env.NODE_ENV === 'production';

@Controller('auth')
export class AuthController {
  constructor(private readonly google: GoogleSignInService) {}

  @Get('google/start')
  @PublicRoute()
  async start(@Res() reply: FastifyReply) {
    const flow = await this.google.begin();
    reply.setCookie('timesight_oauth_flow', flow.flowCookie, {
      httpOnly: true, secure: secure(), sameSite: 'lax', path: '/auth/google', maxAge: 600
    });
    return reply.redirect(flow.url);
  }

  @Get('google/callback')
  @PublicRoute()
  async callback(@Query('code') code: string, @Query('state') state: string,
    @Req() request: AuthenticatedRequest, @Res() reply: FastifyReply) {
    const token = await this.google.complete(code, state, request.cookies?.timesight_oauth_flow);
    reply.clearCookie('timesight_oauth_flow', { path: '/auth/google' });
    reply.setCookie('timesight_session', token, {
      httpOnly: true, secure: secure(), sameSite: 'lax', path: '/', maxAge: 8 * 60 * 60
    });
    return reply.send({ status: 'signed_in' });
  }

  @Get('me')
  me(@Req() request: AuthenticatedRequest) { return request.user; }

  @Post('logout')
  logout(@Res() reply: FastifyReply) {
    reply.clearCookie('timesight_session', { path: '/' });
    return reply.send({ status: 'signed_out' });
  }
}

