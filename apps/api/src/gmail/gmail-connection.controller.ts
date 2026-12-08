import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { RequireRole } from '../auth/auth.decorator';
import type { AuthenticatedRequest } from '../auth/auth.guard';
import { GmailConnectionService } from './gmail-connection.service';

@Controller('gmail/connection')
@RequireRole('admin')
export class GmailConnectionController {
  constructor(private readonly gmail: GmailConnectionService) {}

  @Get()
  status() {
    return this.gmail.status();
  }

  @Get('start')
  async start(@Req() request: AuthenticatedRequest, @Res() reply: FastifyReply) {
    const flow = this.gmail.begin(request.user!.id);
    reply.setCookie('timesight_gmail_flow', flow.cookie, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/gmail/connection',
      maxAge: 600,
    });
    return reply.redirect(flow.url);
  }

  @Get('callback')
  async callback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
  ) {
    await this.gmail.complete(code, state, request.cookies?.timesight_gmail_flow, request.user!.id);
    reply.clearCookie('timesight_gmail_flow', { path: '/gmail/connection' });
    return reply.redirect(process.env.FRONTEND_ORIGIN ?? 'http://localhost:3000');
  }

  @Post('disconnect')
  disconnect(@Req() request: AuthenticatedRequest) {
    return this.gmail.disconnect(request.user!.id);
  }
}
