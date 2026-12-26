import { makeRoomDrafts } from "@t3tools/client-runtime/state/jeongu-drafts";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { startBotMission } from "./botMission.logic.ts";

it("retries a mission whose reply was lost under the same key, and clears it once started", async () => {
  let made = 0;
  const memory = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const drafts = makeRoomDrafts(
    () => memory,
    () => `key-${++made}`,
  );
  const sent: unknown[] = [];
  const start = (reply: "lost" | "ok") =>
    startBotMission(drafts, "site", async (input) => {
      sent.push(input);
      return reply === "lost"
        ? AsyncResult.failure(Cause.interrupt())
        : AsyncResult.success({ runId: "run-1" });
    });

  drafts.edit("site", "  ");
  expect(await start("ok")).toBeNull();
  drafts.edit("site", " Write the page ");
  await start("lost");
  expect(drafts.read("site").text).toBe(" Write the page ");
  await start("ok");
  expect(sent).toEqual([
    { prompt: "Write the page", idempotencyKey: "key-1" },
    { prompt: "Write the page", idempotencyKey: "key-1" },
  ]);
  expect(drafts.read("site").text).toBe("");
});
