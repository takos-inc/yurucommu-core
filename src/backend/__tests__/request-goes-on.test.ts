import { expect, test } from "bun:test";

import {
  createYurucommuBackendApp,
  YURUCOMMU_BACKEND_PLUGIN_API_VERSION,
} from "../index.ts";

const ENV = { APP_URL: "https://test.local", DB_INSTANCE: {} };

// Requests share work, such as one read of a remote actor's key. Workers drop
// the work of a client that disconnects unless `waitUntil` holds it.
test("a request goes on until it has its answer", async () => {
  let finish = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const app = createYurucommuBackendApp({
    plugins: [
      {
        name: "slow",
        apiVersion: YURUCOMMU_BACKEND_PLUGIN_API_VERSION,
        beforeRoutes: ({ app }) => {
          app.get("/api/slow", async (c) => {
            await gate;
            return c.text("done");
          });
        },
      },
    ],
  });
  const kept: Promise<unknown>[] = [];
  const context = {
    waitUntil: (work: Promise<unknown>) => void kept.push(work),
    passThroughOnException: () => {},
    props: {},
  };
  const answer = app.fetch(
    new Request("https://test.local/api/slow"),
    ENV,
    context as never,
  );
  expect(kept.length).toBeGreaterThanOrEqual(1);
  let over = false;
  void kept[0]!.then(() => {
    over = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(over).toBe(false);
  finish();
  expect(await (await answer).text()).toBe("done");
  await kept[0];
});
