import type {
  D1Database,
  KVNamespace,
  R2Bucket,
  R2ListOptions,
} from "@cloudflare/workers-types";
import { expect, test } from "bun:test";
import { wrapCloudflareBindings } from "../../runtime/cloudflare.ts";

test("R2 lists a limited page of keys under a prefix", async () => {
  const calls: (R2ListOptions | undefined)[] = [];
  const pages = [
    { objects: [{ key: "a/1" }], truncated: true, cursor: "next" },
    { objects: [{ key: "a/2" }], truncated: false },
  ];
  const bucket = {
    list: async (options?: R2ListOptions) => {
      calls.push(options);
      return pages[calls.length - 1];
    },
  } as unknown as R2Bucket;
  const { MEDIA } = wrapCloudflareBindings({
    DB: {} as D1Database,
    KV: {} as KVNamespace,
    MEDIA: bucket,
  });

  expect(await MEDIA!.list!("a/", 1)).toEqual({
    keys: ["a/1"],
    complete: false,
  });
  expect(await MEDIA!.list!("a/", 1)).toEqual({
    keys: ["a/2"],
    complete: true,
  });
  expect(calls).toEqual([
    { prefix: "a/", limit: 1 },
    { prefix: "a/", limit: 1 },
  ]);
});
