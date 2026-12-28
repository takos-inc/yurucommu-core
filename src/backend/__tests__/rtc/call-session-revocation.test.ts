import { expect, test } from "bun:test";
import type { InArgs } from "@libsql/client";
import { eq } from "drizzle-orm";
import { actors, sessions } from "../../../db/index.ts";
import { createTestDb } from "../helpers/d1-semantics.ts";
import { CallSignalingDurableObject } from "../../runtime/call-signaling-do.ts";

const ACTOR = "https://local.example/ap/users/alice";

class Storage {
  private readonly values = new Map<string, unknown>();
  private alarmAt: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.values.set(key, value);
  }
  async delete(key: string) {
    return this.values.delete(key);
  }
  async list<T>(options?: { prefix?: string }): Promise<Map<string, T>> {
    return new Map(
      [...this.values].filter(([key]) => key.startsWith(options?.prefix ?? "")),
    ) as Map<string, T>;
  }
  async setAlarm(at: number) {
    this.alarmAt = at;
  }
  async getAlarm() {
    return this.alarmAt;
  }
}

class Socket {
  frames: unknown[] = [];
  closed = false;
  private attachment: unknown;
  constructor(sessionKey: string, expiresAtMs: number) {
    this.attachment = { sessionKey, expiresAtMs };
  }
  serializeAttachment(value: unknown) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(data: string) {
    this.frames.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
}

test("call tickets and live sockets follow the current session and actor deletion", async () => {
  const { db, client } = await createTestDb();
  try {
    await db.insert(actors).values({
      apId: ACTOR,
      type: "Person",
      preferredUsername: "alice",
      inbox: `${ACTOR}/inbox`,
      outbox: `${ACTOR}/outbox`,
      followersUrl: `${ACTOR}/followers`,
      followingUrl: `${ACTOR}/following`,
      publicKeyPem: "fixture-public-key",
      privateKeyPem: "fixture-private-key",
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const expiresAtMs = Date.parse(expiresAt);
    for (const id of ["first", "second"]) {
      await db.insert(sessions).values({
        id,
        memberId: ACTOR,
        accessToken: id,
        expiresAt,
      });
    }

    // Same SQL engine as the route tests, exposed through D1's read surface.
    function prepare(text: string, args: InArgs = []) {
      const execute = () => client.execute({ sql: text, args });
      return {
        bind: (...params: unknown[]) => prepare(text, params as InArgs),
        run: async () => {
          const result = await execute();
          return { success: true, meta: { changes: result.rowsAffected } };
        },
        all: async () => ({ results: (await execute()).rows }),
        raw: async () => {
          const result = await execute();
          return result.rows.map((row) =>
            result.columns.map((column) => row[column]),
          );
        },
        first: async () => (await execute()).rows[0] ?? null,
      };
    }
    const sockets = [
      new Socket("first", expiresAtMs),
      new Socket("second", expiresAtMs),
    ];
    const storage = new Storage();
    const state = {
      storage,
      acceptWebSocket: () => {},
      getWebSockets: () => sockets.filter((socket) => !socket.closed),
    };
    const object = new CallSignalingDurableObject(state, {
      DB: { prepare },
    } as never);
    const mint = (sessionKey: string) =>
      object.fetch(
        new Request("https://call-do/_ticket", {
          method: "POST",
          headers: {
            "X-Call-Actor": ACTOR,
            "X-Call-Session-Key": sessionKey,
            "X-Call-Session-Expires-At": expiresAt,
          },
        }),
      );
    const firstTicket = (await (await mint("first")).json()) as {
      ticket: string;
    };
    expect(firstTicket.ticket).toBeTruthy();
    const secondTicket = (await (await mint("second")).json()) as {
      ticket: string;
    };
    expect(secondTicket.ticket).toBeTruthy();
    expect((await mint("unknown")).status).toBe(401);

    await object.webSocketMessage(sockets[0]!, '{"t":"ping"}');
    await object.webSocketMessage(sockets[1]!, '{"t":"ping"}');
    expect(sockets.map((socket) => socket.frames)).toEqual([
      [{ t: "pong" }],
      [{ t: "pong" }],
    ]);

    await db.insert(sessions).values({
      id: "expired",
      memberId: ACTOR,
      accessToken: "expired",
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const expiredSocket = new Socket("expired", Date.now() - 1_000);
    sockets.push(expiredSocket);
    expect((await mint("expired")).status).toBe(401);
    await object.webSocketMessage(expiredSocket, '{"t":"ping"}');
    expect(expiredSocket.closed).toBe(true);
    expect(expiredSocket.frames).toHaveLength(0);

    const revoke = await object.fetch(
      new Request("https://call-do/_revoke", {
        method: "POST",
        body: JSON.stringify({ sessionKey: "first" }),
      }),
    );
    expect(revoke.status).toBe(204);
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets[1]!.closed).toBe(false);

    await db.delete(sessions).where(eq(sessions.id, "first"));
    const replay = await object.fetch(
      new Request("https://call-do/_ws", {
        headers: {
          Upgrade: "websocket",
          "X-Call-Auth": "ticket",
          "X-Call-Actor": ACTOR,
          "X-Call-Ticket": firstTicket.ticket,
        },
      }),
    );
    expect(replay.status).toBe(401);
    await object.webSocketMessage(sockets[0]!, '{"t":"ping"}');
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets[0]!.frames).toHaveLength(1);
    expect(sockets[1]!.closed).toBe(false);
    const send = object as unknown as {
      send(socket: Socket, frame: { t: "pong" }): void;
    };
    send.send(sockets[0]!, { t: "pong" });
    send.send(sockets[1]!, { t: "pong" });
    await object.fetch(new Request("https://call-do/unknown"));
    expect(sockets[0]!.frames).toHaveLength(1);
    expect(sockets[1]!.frames).toHaveLength(2);
    await object.webSocketMessage(sockets[1]!, '{"t":"ping"}');
    expect(sockets[1]!.frames).toHaveLength(3);

    await db.update(actors).set({ deletedAt: new Date().toISOString() });
    await object.webSocketMessage(sockets[1]!, '{"t":"ping"}');
    expect(sockets[1]!.closed).toBe(true);
    expect(sockets[1]!.frames).toHaveLength(3);
    expect((await mint("second")).status).toBe(401);
    const actorRevoke = await object.fetch(
      new Request("https://call-do/_revoke", {
        method: "POST",
        body: JSON.stringify({ all: true }),
      }),
    );
    expect(actorRevoke.status).toBe(204);
    const secondReplay = await object.fetch(
      new Request("https://call-do/_ws", {
        headers: {
          Upgrade: "websocket",
          "X-Call-Auth": "ticket",
          "X-Call-Actor": ACTOR,
          "X-Call-Ticket": secondTicket.ticket,
        },
      }),
    );
    expect(secondReplay.status).toBe(401);
  } finally {
    client.close();
  }
});
