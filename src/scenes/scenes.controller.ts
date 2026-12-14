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
import { ScenesService } from './scenes.service';

@Controller('api/scenes')
@UseGuards(AuthGuard)
export class ScenesController {
  constructor(private readonly scenes: ScenesService) {}

  @Get() list(@CurrentUser() user: AuthUser) {
    return this.scenes.list(user);
  }
  @Post() create(
    @CurrentUser() user: AuthUser,
    @Body() body: Record<string, unknown>,
  ) {
    return this.scenes.create(user, body ?? {});
  }
  @Put(':id') update(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.scenes.update(user, id, body ?? {});
  }
  @Delete(':id') @HttpCode(204) async remove(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    await this.scenes.remove(user, id);
  }
}
