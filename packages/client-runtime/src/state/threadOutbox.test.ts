import { CommandId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "vite-plus/test";

import { shouldRetryThreadOutboxDelivery } from "./threadOutbox.ts";

it("never resends a V2 command the server refused, even when its reason reads like a lost connection", () => {
  const refused = new OrchestrationV2DispatchCommandError({
    commandId: CommandId.make("command-1"),
    commandType: "message.dispatch",
    message: "Claude is not connected.",
  });
  expect(shouldRetryThreadOutboxDelivery(new Error(refused.message))).toBe(true);
  expect(shouldRetryThreadOutboxDelivery(refused)).toBe(false);
});
