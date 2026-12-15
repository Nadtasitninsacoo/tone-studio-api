import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard, CurrentUser } from './auth.guard';
import { AuthService, bearerFrom, type AuthUser } from './auth.service';

/** Same paths and bodies the web app already speaks (`/api/auth/*`). */
@Controller('api/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  register(@Body() body: Record<string, unknown>, @Req() request: Request) {
    return this.auth.register(body ?? {}, request.headers);
  }

  @Post('login')
  @HttpCode(200)
  login(@Body() body: Record<string, unknown>, @Req() request: Request) {
    return this.auth.login(body ?? {}, request.headers);
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() request: Request) {
    await this.auth.logout(bearerFrom(request.headers));
    return { ok: true };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  me(@CurrentUser() user: AuthUser) {
    return { user };
  }
}
