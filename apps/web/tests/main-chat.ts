import { EMPTY_LEDGER } from "@txtbx/protocol";
import type { TxtbxInspection } from "@txtbx/protocol";

const model = { provider: "fixture", modelId: "chat" };

export const mainInspection: TxtbxInspection = {
  rootConversationId: "main",
  cwd: "/state",
  orchestratorModel: model,
  workerModel: model,
  ledger: EMPTY_LEDGER,
  surfaces: {},
  liveTasks: 0,
  queuedSubmissions: 0,
  usage: null,
  partial: null,
};
