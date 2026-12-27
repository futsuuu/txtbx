import { defineDoc } from "@earendil-works/pi-durable";
import { EMPTY_LEDGER } from "@txtbx/protocol";
import type {
  AssignmentStatus,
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
