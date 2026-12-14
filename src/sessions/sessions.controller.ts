import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import type { AuthUser } from '../auth/auth.service';
import { SessionsService } from './sessions.service';

@Controller('api/sessions')
@UseGuards(AuthGuard)
export class SessionsController {
  constructor(private readonly sessions: SessionsService) {}

  @Get() list(@CurrentUser() user: AuthUser) {
    return this.sessions.list(user);
  }
  @Post() create(
    @CurrentUser() user: AuthUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.sessions.create(user, body ?? {});
  }
  @Get(':id') findOne(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.sessions.findOne(user, id);
  }
  @Put(':id') update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.sessions.update(user, id, body ?? {});
  }
  @Delete(':id') @HttpCode(200) async remove(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    await this.sessions.remove(user, id);
    return { ok: true };
  }
}
