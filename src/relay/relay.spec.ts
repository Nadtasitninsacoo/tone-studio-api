import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import type { AuthUser } from '../auth/auth.service';
import { PROTOCOL, RelayHub, rawToString } from './relay.hub';

/** Real sockets against the real hub, the way the web app's check-relay.js drives the old relay. */
const USERS: Record<string, AuthUser> = {
  'tok-alice': { id: 'u-alice', email: 'a@x.test', displayName: 'Alice' },
  'tok-bob': { id: 'u-bob', email: 'b@x.test', displayName: 'Bob' },
};

type Frame = Record<string, unknown> & { type: string };

class Client {
  frames: Frame[] = [];
  closed = false;
  private waiters: Array<() => void> = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => {
      this.frames.push(JSON.parse(rawToString(d)) as Frame);
      this.waiters.splice(0).forEach((w) => w());
    });
    ws.on('close', () => {
      this.closed = true;
      this.waiters.splice(0).forEach((w) => w());
    });
  }
  static async open(url: string): Promise<Client> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return new Client(ws);
  }
  send(frame: unknown) {
    this.ws.send(JSON.stringify(frame));
  }
  /** Next frame matching `type` (consuming earlier ones), or fail after 2 s. */
  async next(type: string): Promise<Frame> {
    const deadline = Date.now() + 2000;
    for (;;) {
      const at = this.frames.findIndex((f) => f.type === type);
      if (at >= 0) return this.frames.splice(at, 1)[0];
      if (Date.now() > deadline)
        throw new Error(
          `no "${type}" frame; got ${JSON.stringify(this.frames)}`,
        );
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }
  async settle(ms = 80) {
    await new Promise((r) => setTimeout(r, ms));
  }
  close() {
    this.ws.close();
  }
}

describe('RelayHub', () => {
  let server: Server;
  let wss: WebSocketServer;
  let hub: RelayHub;
  let url: string;
  let accounts = true;
  const open: Client[] = [];

  beforeEach(async () => {
    accounts = true;
    hub = new RelayHub({
      authenticate: (t) => Promise.resolve(t ? (USERS[t] ?? null) : null),
      requireAuth: () => accounts,
      maxOperatorsPerRoom: 2,
    });
    server = createServer();
    wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
    wss.on('connection', (ws, req) => hub.handleConnection(ws, req));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    open.splice(0).forEach((c) => c.close());
    hub.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const connect = async () => {
    const c = await Client.open(url);
    open.push(c);
    return c;
  };
  const host = async (room = 'ABC123', token = 'tok-alice') => {
    const c = await connect();
    c.send({ type: 'host', protocol: PROTOCOL, room, name: 'desk', token });
    await c.next('hello');
    return c;
  };
  const join = async (room = 'ABC123', token = 'tok-bob') => {
    const c = await connect();
    c.send({ type: 'join', protocol: PROTOCOL, room, name: 'op', token });
    return c;
  };

  it('routes a command to the desk and its ack back to only the operator that asked', async () => {
    const desk = await host();
    const op1 = await join();
    const op2 = await join();
    await op1.next('hello');
    await op2.next('hello');

    const command = { kind: 'channelMute', channel: 3, odd: [1, { x: 'ไทย' }] };
    op1.send({ type: 'command', id: '1', command });
    op2.send({ type: 'command', id: '1', command }); // the same id from two surfaces

    const a = await desk.next('command');
    const b = await desk.next('command');
    expect(a.command).toEqual(command); // forwarded untouched
    expect(a.id).not.toBe(b.id); // namespaced, so the acks cannot collide

    desk.send({ type: 'ack', id: a.id, ok: true });
    const ack = await op1.next('ack');
    expect(ack.id).toBe('1'); // un-namespaced on the way back
    await op2.settle();
    expect(op2.frames.some((f) => f.type === 'ack')).toBe(false);
  });

  it('never lets a second desk replace the first', async () => {
    await host();
    const second = await connect();
    second.send({
      type: 'host',
      protocol: PROTOCOL,
      room: 'ABC123',
      token: 'tok-alice',
    });
    expect((await second.next('error')).code).toBe('room-taken');
  });

  it('catches a joining operator up with the cached state, catalog and rig', async () => {
    const desk = await host();
    desk.send({ type: 'state', v: 1 });
    desk.send({ type: 'rigCatalog', v: 2 });
    desk.send({ type: 'rig', v: 3 });
    await desk.settle();
    const op = await join();
    await op.next('hello');
    expect((await op.next('state')).v).toBe(1);
    expect((await op.next('rigCatalog')).v).toBe(2);
    expect((await op.next('rig')).v).toBe(3);
  });

  it("does not serve a dead desk's rig to the next operator", async () => {
    const desk = await host();
    const watcher = await join();
    await watcher.next('hello');
    desk.send({ type: 'rig', v: 'old' });
    await desk.settle();
    desk.close();
    await watcher.next('peers');
    await watcher.settle();

    const again = await host(); // same room, new desk
    const late = await join();
    await late.next('hello');
    await late.settle();
    expect(late.frames.some((f) => f.type === 'rig')).toBe(false);
    again.close();
  });

  it('requires a valid session once accounts exist', async () => {
    for (const first of [
      { type: 'host', room: 'ABC123' },
      { type: 'host', room: 'ABC123', token: 'forged' },
      { type: 'list' },
    ]) {
      const c = await connect();
      c.send({ ...first, protocol: PROTOCOL });
      expect((await c.next('error')).code).toBe('unauthorized');
    }
  });

  it('stays open with no accounts (the single-machine install)', async () => {
    accounts = false;
    const c = await connect();
    c.send({ type: 'host', protocol: PROTOCOL, room: 'ABC123' });
    await c.next('hello');
  });

  it('refuses weak room codes and a mismatched protocol', async () => {
    const weak = await connect();
    weak.send({
      type: 'host',
      protocol: PROTOCOL,
      room: 'abc',
      token: 'tok-alice',
    });
    expect((await weak.next('error')).code).toBe('bad-room');
    const old = await connect();
    old.send({ type: 'host', protocol: 1, room: 'ABC123', token: 'tok-alice' });
    expect((await old.next('error')).code).toBe('protocol');
  });

  it('charges room-code guesses, then refuses further tries from that address', async () => {
    await host();
    let last = '';
    for (let i = 0; i < 6; i++) {
      const g = await join(`GUESS${i}X`);
      last = String((await g.next('error')).code);
      if (last === 'too-many-attempts') break;
    }
    expect(last).toBe('too-many-attempts');
    // even the right code is refused during the delay
    const right = await join('ABC123');
    expect((await right.next('error')).code).toBe('too-many-attempts');
  });

  it('does not let another account take over a room that has operators', async () => {
    const desk = await host('ABC123', 'tok-alice');
    const op = await join('ABC123', 'tok-bob');
    await op.next('hello');
    desk.close();
    await op.next('peers');
    const squatter = await connect();
    squatter.send({
      type: 'host',
      protocol: PROTOCOL,
      room: 'ABC123',
      token: 'tok-bob',
    });
    // bob is a different account from the one that opened the room
    expect((await squatter.next('error')).code).toBe('room-taken');
  });

  it('caps operators per room', async () => {
    await host();
    for (let i = 0; i < 2; i++) await (await join()).next('hello');
    const extra = await join();
    expect((await extra.next('error')).code).toBe('room-full');
  });

  it('lists room names and head counts, never a room code', async () => {
    await host('SECRET99', 'tok-alice');
    const browser = await connect();
    browser.send({ type: 'list', protocol: PROTOCOL, token: 'tok-bob' });
    const rooms = await browser.next('rooms');
    expect(rooms.rooms).toEqual([{ name: 'desk', operators: 0 }]);
    expect(JSON.stringify(rooms)).not.toContain('SECRET99');
  });

  it('drops a surface that never says hello properly', async () => {
    const c = await connect();
    c.send({ type: 'command', id: '1', command: {} });
    expect((await c.next('error')).code).toBe('expected-hello');
  });
});
