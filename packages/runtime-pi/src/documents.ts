import { defineDoc } from "@earendil-works/pi-durable";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import type {
  AssignmentStatus,
  SurfaceArtifacts,
  TxtbxLedger,
  WorkerAssignment,
  WorkerReport,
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

// The live run failure is replaced by the next run. Remember which abort we
// already projected so reopening before that run does not duplicate events.
export const AbortProjectionDoc = defineDoc<{ taskId?: number }>({
  kind: "txtbx.abort-projection",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export type AssignmentDocument = {
  assignment?: WorkerAssignment;
  status?: AssignmentStatus;
  report?: WorkerReport;
};

export const AssignmentDoc = defineDoc<AssignmentDocument>({
  kind: "txtbx.assignment",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});
