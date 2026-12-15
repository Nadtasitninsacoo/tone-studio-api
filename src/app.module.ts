import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { DatabaseModule } from './database/database.module';
import { HealthController } from './health/health.controller';
import { NotchModule } from './notch/notch.module';
import { PresetsModule } from './presets/presets.module';
import { RecordingsModule } from './recordings/recordings.module';
import { RelayModule } from './relay/relay.module';
import { ScenesModule } from './scenes/scenes.module';
import { SessionsModule } from './sessions/sessions.module';
import { SoundCodesModule } from './sound-codes/sound-codes.module';

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    RecordingsModule,
    SessionsModule,
    ScenesModule,
    SoundCodesModule,
    RelayModule,
    PresetsModule,
    NotchModule,
  ],
  controllers: [AppController, HealthController],
  providers: [AppService],
})
export class AppModule {}
