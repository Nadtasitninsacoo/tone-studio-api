import { Module } from '@nestjs/common';
import { SoundCodesController } from './sound-codes.controller';

@Module({ controllers: [SoundCodesController] })
export class SoundCodesModule {}
