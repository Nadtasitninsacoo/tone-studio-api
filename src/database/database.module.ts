import { Global, Module } from '@nestjs/common';
import { DatabaseService } from './database.service';

/** Global so later modules (auth, recordings) inject the one pool without re-importing. */
@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
