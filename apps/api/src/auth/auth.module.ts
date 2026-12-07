import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { GoogleSignInService } from './google-signin.service';

@Module({
  controllers: [AuthController],
  providers: [GoogleSignInService, { provide: APP_GUARD, useClass: AuthGuard }]
})
export class AuthModule {}

