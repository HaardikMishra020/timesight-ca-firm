import { Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { RequireRole } from '../auth/auth.decorator';
import type { AuthenticatedRequest } from '../auth/auth.guard';
import { GmailConnectionService } from './gmail-connection.service';

@ApiTags('gmail')
@Controller('gmail/connection')
@RequireRole('admin')
export class GmailConnectionController {
  constructor(private readonly gmail: GmailConnectionService) {}

  @Get()
  @ApiOperation({ summary: 'Mailbox connection state, account and last sync; tokens are never returned' })
  status() {
    return this.gmail.status();
  }

  @Get('start')
  @ApiOperation({ summary: 'Start the read-only Gmail grant for the firm mailbox (Admin); redirects to Google' })
  async start(@Req() request: AuthenticatedRequest, @Res() reply: FastifyReply) {
    const flow = await this.gmail.begin(request.user!.id);
    reply.setCookie('timesight_gmail_flow', flow.cookie, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/gmail/connection',
      maxAge: 600,
    });
    return reply.redirect(flow.url, 302);
  }

  @Get('callback')
  @ApiOperation({ summary: 'Finish the Gmail grant and store the refresh token encrypted' })
  async callback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
  ) {
    await this.gmail.complete(code, state, request.cookies?.timesight_gmail_flow, request.user!.id);
    reply.clearCookie('timesight_gmail_flow', { path: '/gmail/connection' });
    return reply.redirect(process.env.FRONTEND_ORIGIN ?? 'http://localhost:3000', 302);
  }

  @Post('disconnect')
  @ApiOperation({ summary: 'Revoke and wipe the stored token; the sync point is kept for a later reconnect' })
  disconnect(@Req() request: AuthenticatedRequest) {
    return this.gmail.disconnect(request.user!.id);
  }
}
