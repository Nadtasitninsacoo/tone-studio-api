import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { WebSocketServer } from 'ws';
import { AuthService } from '../auth/auth.service';
import { DatabaseService } from '../database/database.service';
import { MAX_FRAME_BYTES, RelayHub } from './relay.hub';

/**
 * Attaches the relay to this server's HTTP listener at `RELAY_PATH` (default `/relay`), so one
 * process and one port serve the API and the relay. Only that path is upgraded; any other
 * upgrade request is dropped.
 */
@Injectable()
export class RelayService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('Relay');
  private hub: RelayHub | null = null;
  private wss: WebSocketServer | null = null;

  constructor(
    private readonly adapter: HttpAdapterHost,
    private readonly auth: AuthService,
    private readonly database: DatabaseService,
  ) {}

  onApplicationBootstrap(): void {
    const path = process.env.RELAY_PATH?.trim() || '/relay';
    const server =
      this.adapter.httpAdapter.getHttpServer() as import('node:http').Server;

    this.hub = new RelayHub({
      authenticate: (token) => this.auth.userFromToken(token),
      requireAuth: () => this.database.isConfigured(),
      maxRooms: Number(process.env.RELAY_MAX_ROOMS ?? 200),
      maxOperatorsPerRoom: Number(process.env.RELAY_MAX_OPERATORS ?? 16),
      log: (message) => this.logger.log(message),
    });
    this.hub.start();
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_FRAME_BYTES,
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== path) {
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) =>
        this.hub!.handleConnection(ws, req),
      );
    });
    this.logger.log(
      `relay on ${path} (${this.database.isConfigured() ? 'accounts required' : 'open: no database configured'})`,
    );
  }

  onApplicationShutdown(): void {
    this.hub?.stop();
    this.wss?.close();
  }
}
