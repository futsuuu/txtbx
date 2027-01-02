import { defineDoc } from "@earendil-works/pi-durable";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import type {
  SurfaceArtifacts,
  TxtbxLedger,
  WorkerReport,
  WorkerWork,
  WorkStatus,
} from "@txtbx/protocol";

export const LedgerDoc = defineDoc<TxtbxLedger>({
  kind: "txtbx.ledger",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => structuredClone(EMPTY_LEDGER),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export const SurfaceArtifactsDoc = defineDoc<SurfaceArtifacts>({
  kind: "txtbx.surface-artifacts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

// Store the prompt with Pi's request ID in the same admission transaction.
export const RunRequestsDoc = defineDoc<Record<string, string>>({
  kind: "txtbx.run-requests",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

// Bind creation keys to inbox items in the same commit that admits their notices.
export const InboxCreationKeysDoc = defineDoc<Record<string, string>>({
  kind: "txtbx.inbox-creation-keys",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

// The live run failure is replaced by the next run. Remember which abort we
// already projected so reopening before that run does not duplicate events.
export const AbortProjectionDoc = defineDoc<{
  taskId?: number;
  pending?: { id: string; workStopped?: boolean };
}>({
  kind: "txtbx.abort-projection",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export type WorkDocument = {
  work?: WorkerWork;
  status?: WorkStatus;
  report?: WorkerReport;
};

export const WorkDoc = defineDoc<WorkDocument>({
  kind: "txtbx.work",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});
