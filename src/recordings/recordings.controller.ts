import {
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Body,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { diskStorage } from 'multer';
import { unauthorized } from '../auth/auth.errors';
import { AuthGuard, CurrentUser } from '../auth/auth.guard';
import { AuthService, bearerFrom, type AuthUser } from '../auth/auth.service';
import { verifyGrant } from '../common/file-grant';
import { parseRange } from '../common/http-range';
import {
  MAX_UPLOAD_BYTES,
  RecordingsService,
  ensureRecordingsRoot,
  newRecordingFilename,
} from './recordings.service';

@Controller('api/recordings')
export class RecordingsController {
  constructor(
    private readonly recordings: RecordingsService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  @UseGuards(AuthGuard)
  list(@CurrentUser() user: AuthUser) {
    return this.recordings.list(user);
  }

  @Post()
  @UseGuards(AuthGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (_req, _file, cb) => cb(null, ensureRecordingsRoot()),
        filename: (_req, _file, cb) => cb(null, newRecordingFilename()),
      }),
      limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    }),
  )
  create(
    @CurrentUser() user: AuthUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() fields: Record<string, unknown>,
  ) {
    return this.recordings.create(user, file, fields ?? {});
  }

  @Get(':id')
  @UseGuards(AuthGuard)
  findOne(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.recordings.findOne(user, id);
  }

  @Delete(':id')
  @UseGuards(AuthGuard)
  @HttpCode(200)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.recordings.remove(user, id);
    return { ok: true };
  }

  /**
   * Two ways in, both checked: a grant (`?g=`, for `<audio src>` / `<a download>`) or the
   * session token. Streamed, never buffered, with `Range` so an `<audio>` element can seek.
   */
  @Get(':id/file')
  async file(
    @Param('id') id: string,
    @Query('g') grant: string | undefined,
    @Query('download') download: string | undefined,
    @Headers('range') rangeHeader: string | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const grantOk = verifyGrant(id, grant);
    let owner: AuthUser | null = null;
    if (!grantOk) {
      owner = await this.auth.userFromToken(bearerFrom(request.headers));
      if (owner === null) throw unauthorized();
    }

    const file = await this.recordings.fileFor(id, owner, grantOk);
    const name = file.name.replace(/[^\w.\- ]+/g, '_') || 'take';
    response.setHeader('Content-Type', 'audio/wav');
    response.setHeader('Accept-Ranges', 'bytes');
    // Private: one person's recording must not be held by a shared proxy.
    response.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    if (download === '1') {
      // Required, not cosmetic: the HTML `download` attribute is ignored cross-origin.
      response.setHeader(
        'Content-Disposition',
        `attachment; filename="${name}.wav"`,
      );
    }

    const range = parseRange(rangeHeader, file.size);
    if (range === null) {
      response.setHeader('Content-Length', String(file.size));
      return new StreamableFile(file.stream());
    }
    response.status(206);
    response.setHeader(
      'Content-Range',
      `bytes ${range.start}-${range.end}/${file.size}`,
    );
    response.setHeader('Content-Length', String(range.end - range.start + 1));
    return new StreamableFile(file.stream(range));
  }
}
