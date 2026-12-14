import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { apiError } from '../auth/auth.errors';
import { AuthGuard } from '../auth/auth.guard';
import {
  formatShortCode,
  looksLikeSoundCode,
  readShortCode,
  shortIdFromDigest,
} from '../common/sound-code';

const MAX_CODE_BYTES = 64 * 1024;
const codesDir = () =>
  path.resolve(
    process.cwd(),
    process.env.SOUND_CODES_DIR?.trim() || 'data/sound-codes',
  );

/**
 * Short sound codes name a full code stored here. Content-addressed: the id is the hash of the
 * full code, so the same sound is one file and a code can never be overwritten with another.
 * Files, not MySQL: a few hundred bytes each, never listed.
 */
@Controller('api/sound-codes')
@UseGuards(AuthGuard)
export class SoundCodesController {
  @Post()
  async store(@Body() body: Record<string, unknown>) {
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (Buffer.byteLength(code) > MAX_CODE_BYTES || !looksLikeSoundCode(code)) {
      throw apiError(400, 'bad-code', 'ไม่ใช่รหัสเสียง');
    }
    const id = shortIdFromDigest(createHash('sha256').update(code).digest());
    await mkdir(codesDir(), { recursive: true });
    try {
      // `wx`: never replace — an existing file already holds this sound.
      await writeFile(path.join(codesDir(), `${id}.txt`), code, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return { short: formatShortCode(id) };
  }

  @Get()
  async read(@Query('id') raw: string | undefined) {
    const id = readShortCode(raw ?? '');
    if (!id) throw apiError(400, 'bad-id', 'ไม่ใช่รหัสสั้น');
    try {
      return {
        code: await readFile(path.join(codesDir(), `${id}.txt`), 'utf8'),
      };
    } catch {
      throw apiError(
        404,
        'not-found',
        'ไม่พบรหัสนี้ในเครื่องนี้ — ใช้รหัสเต็มแทน',
      );
    }
  }
}
