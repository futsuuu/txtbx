import { copyJson } from "@earendil-works/chord/json";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { WorkRecord } from "@txtbx/protocol";
import { LedgerDoc } from "./documents.ts";

export async function listWorkRecords(
  tx: Tx,
  conversationId: ConversationId,
): Promise<Array<WorkRecord>> {
  const { works } = await tx.doc(LedgerDoc, conversationId);
  // Detach the records from the transaction draft without changing their wire shape.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return copyJson(Object.values(works)) as Array<WorkRecord>;
}
