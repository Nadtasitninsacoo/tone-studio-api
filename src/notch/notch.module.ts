import { Module } from '@nestjs/common';
import { NotchController } from './notch.controller';
import { NotchService } from './notch.service';

@Module({ controllers: [NotchController], providers: [NotchService] })
export class NotchModule {}
