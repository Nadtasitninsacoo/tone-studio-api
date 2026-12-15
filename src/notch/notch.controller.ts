import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { apiError } from '../auth/auth.errors';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import type { AuthUser } from '../auth/auth.service';
import { NotchService } from './notch.service';
import { QuantumNotchService } from './quantum.service';

/** IBM's ids are short alphanumeric strings; an allowlist, never a sanitiser. */
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const checkJob = (id: string) => {
  if (!JOB_ID.test(id)) throw apiError(404, 'not-found', 'ไม่พบงานนี้');
};

/** Signed-in only: the work is bounded, but an anonymous endpoint that burns CPU or a shared quota is still one to avoid. */
@Controller('api/notch')
@UseGuards(AuthGuard)
export class NotchController {
  constructor(
    private readonly notch: NotchService,
    private readonly quantum: QuantumNotchService,
  ) {}

  @Post('solve')
  @HttpCode(200)
  solve(@Body() body: unknown) {
    return this.notch.solve(body);
  }

  /** Only whether IBM is set up: never a key, a CRN or a hostname. */
  @Get('status')
  status() {
    return { quantum: this.quantum.status() };
  }

  @Post('quantum')
  @HttpCode(200)
  startQuantum(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.quantum.start(user, body);
  }

  @Get('quantum/:jobId')
  pollQuantum(@CurrentUser() user: AuthUser, @Param('jobId') jobId: string) {
    checkJob(jobId);
    return this.quantum.poll(user, jobId);
  }

  @Delete('quantum/:jobId')
  @HttpCode(204)
  async cancelQuantum(
    @CurrentUser() user: AuthUser,
    @Param('jobId') jobId: string,
  ) {
    checkJob(jobId);
    await this.quantum.cancel(user, jobId);
  }
}
