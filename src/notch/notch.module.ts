import { Module } from '@nestjs/common';
import { NotchController } from './notch.controller';
import { NotchService } from './notch.service';
import { QuantumNotchService } from './quantum.service';

@Module({
  controllers: [NotchController],
  providers: [NotchService, QuantumNotchService],
})
export class NotchModule {}
