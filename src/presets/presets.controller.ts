import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import type { AuthUser } from '../auth/auth.service';
import { PresetsService } from './presets.service';

@Controller('api/presets')
@UseGuards(AuthGuard)
export class PresetsController {
  constructor(private readonly presets: PresetsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.presets.list(user);
  }

  /** Upsert by client-minted id: the preset exists in the browser before any account does. */
  @Put(':id')
  @HttpCode(200)
  async put(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    await this.presets.upsert(user, id, body);
    return { ok: true };
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.presets.remove(user, id);
  }
}
