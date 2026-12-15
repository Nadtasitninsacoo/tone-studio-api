import { Controller, Get } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

/**
 * `GET /health` — is the process up, and is the optional database reachable.
 *
 * Always 200 while the process runs: a missing or down database is reported in the body,
 * because it must not make a load balancer kill a server that can still serve takes from disk.
 * The body never includes an error message, host or credential.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async get() {
    return { status: 'ok', database: await this.database.check() };
  }
}
