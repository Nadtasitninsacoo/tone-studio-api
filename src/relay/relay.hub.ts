import type { IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import { LoginThrottle } from '../auth/login-throttle';
import type { AuthUser } from '../auth/auth.service';

/**
 * The dumb middle of remote mix control, ported from the web app's `relay/server.js`
 * (protocol 2, same frames) and hardened. Contract: the web repo's docs/remote-mix-protocol.md.
 *
 * WHAT IT MUST NOT BECOME: **it never originates a command and never edits one.** The single
 * exception is the envelope: `id` is namespaced on the way through so an ack finds its way
 * back to the operator that asked, and un-namespaced on the way out. The `command` object is
 * forwarded untouched, and nothing inside any frame is read — validation is the desk's.
 *
 * WHAT CHANGED FROM THE STANDALONE RELAY (the reasons it was a fault, not just a gap):
 * - **When accounts exist, `host`, `join` and `list` need a session token** (an optional
 *   `token` field on the first frame). Same rule as the AI routes: with no database there are
 *   no accounts to require, so the single-machine install keeps working open.
 * - **A room is bound to the account that opened it.** A different account cannot take it over
 *   while it still has operators in it.
 * - **Room codes are validated** (`A–Z0–9`, 6–32 chars) and **guesses are throttled** per
 *   address, so the six characters are no longer the only thing between a stranger and a desk.
 * - **The Rig frames no longer outlive their host** (the old relay served a dead desk's last
 *   rig to the next operator), and rooms/operators are capped.
 * - **Heartbeat**: a socket that stopped answering is dropped instead of holding a room.
 */

export const PROTOCOL = 2;
/** Matches `MAX_REMOTE_FRAME_BYTES` in the web app. Both ends bound the wire. */
export const MAX_FRAME_BYTES = 64 * 1024;
const ROOM_CODE = /^[A-Z0-9]{6,32}$/;

export interface Peer extends WebSocket {
  connId: string;
  role: 'host' | 'operator' | 'browser' | null;
  room: string | null;
  opName: string;
  userId: string | null;
  address: string;
  chain: Promise<void>;
  alive: boolean;
}

interface Room {
  host: Peer | null;
  hostName: string;
  hostUserId: string | null;
  lastState: unknown;
  lastCatalog: unknown;
  lastRig: unknown;
  operators: Map<string, Peer>;
}

export interface HubOptions {
  /** Resolves a session token; `null` for an invalid one. */
  authenticate: (token: string | null) => Promise<AuthUser | null>;
  /** Evaluated per connection: true once a database (accounts) is configured. */
  requireAuth: () => boolean;
  maxRooms?: number;
  maxOperatorsPerRoom?: number;
  heartbeatMs?: number;
  log?: (message: string) => void;
}

/** `ws` hands over a Buffer, an ArrayBuffer or fragments; text frames are UTF-8 in all three. */
export function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function addressOf(req: IncomingMessage): string {
  if (process.env.TRUST_PROXY?.trim() === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
      ?.split(',')[0]
      ?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export class RelayHub {
  private readonly rooms = new Map<string, Room>();
  private readonly browsers = new Set<Peer>();
  private readonly throttle = new LoginThrottle();
  private readonly sockets = new Set<Peer>();
  private counter = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: HubOptions) {}

  private get log() {
    return this.options.log ?? (() => {});
  }

  start(): void {
    const every = this.options.heartbeatMs ?? 30_000;
    this.timer = setInterval(() => {
      for (const peer of this.sockets) {
        if (!peer.alive) {
          peer.terminate();
          continue;
        }
        peer.alive = false;
        peer.ping();
      }
    }, every);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const peer of this.sockets) peer.terminate();
  }

  handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const peer = ws as Peer;
    this.counter += 1;
    peer.connId = `c${this.counter}`;
    peer.role = null;
    peer.room = null;
    peer.opName = 'operator';
    peer.userId = null;
    peer.address = addressOf(req);
    peer.chain = Promise.resolve();
    peer.alive = true;
    this.sockets.add(peer);

    peer.on('pong', () => {
      peer.alive = true;
    });
    // Frames are handled strictly in order even though authenticating is async.
    peer.on('message', (data, isBinary) => {
      peer.chain = peer.chain
        .then(() => this.onMessage(peer, data, isBinary))
        .catch(() => {});
    });
    peer.on('close', () => this.onClose(peer));
    peer.on('error', () => {
      // Nothing useful is carried here and `close` always follows.
    });
  }

  /* ------------------------------------------------------------------ */

  private send(peer: Peer, frame: unknown): void {
    if (peer.readyState !== WebSocket.OPEN) return;
    peer.send(JSON.stringify(frame));
  }

  private fail(peer: Peer, code: string, message: string): void {
    this.send(peer, { type: 'error', code, message });
    peer.close();
  }

  private operatorList(room: Room) {
    return [...room.operators.entries()].map(([id, p]) => ({
      id,
      name: p.opName,
    }));
  }

  /** The host is in the operator's list: the only way a surface can tell "desk open" from "desk closed". */
  private peerListForOperator(room: Room, exceptId: string) {
    const peers = room.host ? [{ id: 'host', name: room.hostName }] : [];
    for (const [id, p] of room.operators)
      if (id !== exceptId) peers.push({ id, name: p.opName });
    return peers;
  }

  /**
   * What is open, as the relay will describe it. **The room code is never in here** — listing it
   * would turn a browse into a skeleton key. A room whose host has gone is not listed at all.
   */
  private roomList() {
    const open: Array<{ name: string; operators: number }> = [];
    for (const room of this.rooms.values()) {
      if (room.host)
        open.push({ name: room.hostName, operators: room.operators.size });
    }
    return open;
  }

  private broadcastRooms(): void {
    if (this.browsers.size === 0) return;
    const frame = { type: 'rooms', rooms: this.roomList() };
    for (const p of this.browsers) this.send(p, frame);
  }

  private broadcastPeers(room: Room, except?: Peer): void {
    if (room.host && room.host !== except) {
      this.send(room.host, { type: 'peers', peers: this.operatorList(room) });
    }
    for (const [id, p] of room.operators) {
      if (p === except) continue;
      this.send(p, {
        type: 'peers',
        peers: this.peerListForOperator(room, id),
      });
    }
  }

  /** Throws nothing: `null` plus the reason already sent means the connection was refused. */
  private async authorize(
    peer: Peer,
    frame: Record<string, unknown>,
  ): Promise<AuthUser | null | 'open'> {
    if (!this.options.requireAuth()) return 'open';
    const token = typeof frame.token === 'string' ? frame.token : null;
    const user = await this.options.authenticate(token);
    if (user === null) {
      this.fail(peer, 'unauthorized', 'ต้องเข้าสู่ระบบก่อนใช้การควบคุมระยะไกล');
      return null;
    }
    return user;
  }

  private throttled(peer: Peer): boolean {
    const wait = this.throttle.check(`relay|${peer.address}`);
    if (wait > 0) {
      this.fail(
        peer,
        'too-many-attempts',
        `try again in ${Math.ceil(wait / 1000)}s`,
      );
      return true;
    }
    return false;
  }

  private async onMessage(
    peer: Peer,
    data: RawData,
    isBinary: boolean,
  ): Promise<void> {
    if (isBinary) return;
    const raw = rawToString(data);
    if (raw.length > MAX_FRAME_BYTES) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const frame = parsed as Record<string, unknown>;

    /* --- the first frame decides what this connection is ---------------- */
    if (peer.role === null || peer.role === 'browser') {
      return this.onFirstFrame(peer, frame);
    }

    const room = peer.room ? this.rooms.get(peer.room) : undefined;
    if (!room) return;

    /* --- from the desk -------------------------------------------------- */
    if (peer.role === 'host') {
      switch (frame.type) {
        case 'state':
          room.lastState = frame;
          for (const o of room.operators.values()) this.send(o, frame);
          return;
        // Forwarded whole and cached, exactly as `state` is. Nothing inside is read.
        case 'rigCatalog':
          room.lastCatalog = frame;
          for (const o of room.operators.values()) this.send(o, frame);
          return;
        case 'rig':
          room.lastRig = frame;
          for (const o of room.operators.values()) this.send(o, frame);
          return;
        case 'meters':
          // Dropped, not queued, when a socket is behind: a late meter is a picture of a moment that has gone.
          for (const o of room.operators.values())
            if (o.bufferedAmount === 0) this.send(o, frame);
          return;
        case 'ack': {
          const id = typeof frame.id === 'string' ? frame.id : '';
          const split = id.indexOf('#');
          if (split < 0) return;
          const operator = room.operators.get(id.slice(0, split));
          if (operator)
            this.send(operator, { ...frame, id: id.slice(split + 1) });
          return;
        }
        case 'bye':
          peer.close();
          return;
        default:
          return;
      }
    }

    /* --- from a surface ------------------------------------------------- */
    if (peer.role === 'operator' && frame.type === 'command' && room.host) {
      // The id is namespaced so the ack finds its way home; `command` is untouched.
      this.send(room.host, {
        type: 'command',
        id: `${peer.connId}#${typeof frame.id === 'string' ? frame.id : ''}`,
        from: peer.opName,
        command: frame.command,
      });
    }
  }

  private async onFirstFrame(
    peer: Peer,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const kind = frame.type;
    if (kind !== 'list' && kind !== 'host' && kind !== 'join') {
      return this.fail(
        peer,
        'expected-hello',
        'the first frame must be host or join',
      );
    }
    if (kind === 'list' && peer.role !== null) return; // already a browser
    if (frame.protocol !== PROTOCOL) {
      return this.fail(peer, 'protocol', `relay speaks protocol ${PROTOCOL}`);
    }
    if (this.throttled(peer)) return;

    const who = await this.authorize(peer, frame);
    if (who === null) return;
    const userId = who === 'open' ? null : who.id;

    if (kind === 'list') {
      peer.role = 'browser';
      this.browsers.add(peer);
      this.send(peer, { type: 'rooms', rooms: this.roomList() });
      return;
    }

    const code = (
      typeof frame.room === 'string' ? frame.room : ''
    ).toUpperCase();
    if (kind === 'host') return this.host(peer, frame, code, userId);
    return this.join(peer, frame, code, userId);
  }

  private host(
    peer: Peer,
    frame: Record<string, unknown>,
    code: string,
    userId: string | null,
  ): void {
    if (code === '')
      return this.fail(peer, 'no-room', 'a host must name a room');
    if (!ROOM_CODE.test(code)) {
      return this.fail(
        peer,
        'bad-room',
        'room code must be 6–32 letters or digits',
      );
    }
    const existing = this.rooms.get(code);
    if (existing?.host && existing.host.readyState === WebSocket.OPEN) {
      // Never replace a host: two desks under one code is commands landing on the wrong machine.
      return this.fail(
        peer,
        'room-taken',
        'that room already has a desk in it',
      );
    }
    if (
      existing &&
      existing.hostUserId !== null &&
      existing.hostUserId !== userId &&
      existing.operators.size > 0
    ) {
      // A room is bound to the account that opened it; nobody else inherits its operators.
      return this.fail(
        peer,
        'room-taken',
        'that room belongs to another account',
      );
    }
    if (!existing && this.rooms.size >= (this.options.maxRooms ?? 200)) {
      return this.fail(peer, 'server-full', 'too many open rooms');
    }

    const room: Room = existing ?? {
      host: null,
      hostName: '',
      hostUserId: userId,
      lastState: null,
      lastCatalog: null,
      lastRig: null,
      operators: new Map(),
    };
    room.host = peer;
    room.hostName = String(
      typeof frame.name === 'string' ? frame.name : 'desk',
    ).slice(0, 120);
    room.hostUserId = userId;
    room.lastState = null;
    this.rooms.set(code, room);

    peer.role = 'host';
    peer.room = code;
    peer.userId = userId;
    this.send(peer, {
      type: 'hello',
      protocol: PROTOCOL,
      peers: this.operatorList(room),
    });
    this.broadcastPeers(room, peer);
    this.broadcastRooms();
    this.log(
      `host joined ${code} (${room.operators.size} operator(s) waiting)`,
    );
  }

  private join(
    peer: Peer,
    frame: Record<string, unknown>,
    code: string,
    userId: string | null,
  ): void {
    const room = ROOM_CODE.test(code) ? this.rooms.get(code) : undefined;
    if (!room || !room.host) {
      // Refused, not parked (a surface waiting in an empty room looks like ignored commands) — and charged,
      // because this is how a code is guessed.
      this.throttle.fail(`relay|${peer.address}`);
      return this.fail(peer, 'no-room', 'that room is not open');
    }
    if (room.operators.size >= (this.options.maxOperatorsPerRoom ?? 16)) {
      return this.fail(peer, 'room-full', 'too many operators in that room');
    }
    this.throttle.succeed(`relay|${peer.address}`);

    this.browsers.delete(peer);
    peer.role = 'operator';
    peer.room = code;
    peer.userId = userId;
    peer.opName = String(
      typeof frame.name === 'string' ? frame.name : 'operator',
    ).slice(0, 120);
    room.operators.set(peer.connId, peer);

    this.send(peer, {
      type: 'hello',
      protocol: PROTOCOL,
      room: code,
      // A surface that has just joined must know whether there is a desk to talk to now, not at the next broadcast.
      peers: this.peerListForOperator(room, peer.connId),
    });
    if (room.lastState) this.send(peer, room.lastState);
    if (room.lastCatalog) this.send(peer, room.lastCatalog);
    if (room.lastRig) this.send(peer, room.lastRig);
    this.broadcastPeers(room, peer);
    this.broadcastRooms();
    this.log(`operator "${peer.opName}" joined ${code}`);
  }

  private onClose(peer: Peer): void {
    this.sockets.delete(peer);
    this.browsers.delete(peer);
    const room = peer.room ? this.rooms.get(peer.room) : undefined;
    if (!room || peer.room === null) return;

    if (peer.role === 'host' && room.host === peer) {
      room.host = null;
      room.lastState = null;
      room.lastCatalog = null; // a dead desk's last rig must not be served to the next operator
      room.lastRig = null;
      this.log(`host left ${peer.room}`);
      // Operators are told, not disconnected: the desk's page may be reloading.
      this.broadcastPeers(room);
      if (room.operators.size === 0) this.rooms.delete(peer.room);
      this.broadcastRooms();
      return;
    }
    if (peer.role === 'operator') {
      room.operators.delete(peer.connId);
      this.log(`operator "${peer.opName}" left ${peer.room}`);
      if (!room.host && room.operators.size === 0) this.rooms.delete(peer.room);
      else this.broadcastPeers(room);
      this.broadcastRooms();
    }
  }
}
