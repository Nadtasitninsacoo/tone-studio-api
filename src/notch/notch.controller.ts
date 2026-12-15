import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { NotchService } from './notch.service';

/** Signed-in only: the work is bounded, but an anonymous endpoint that burns CPU is still one to avoid. */
@Controller('api/notch')
@UseGuards(AuthGuard)
export class NotchController {
  constructor(private readonly notch: NotchService) {}

  @Post('solve')
  @HttpCode(200)
  solve(@Body() body: unknown) {
    return this.notch.solve(body);
  }
}
