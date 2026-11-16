/**
 * The one canonical correction terms digest. Kept pure so the recovery ledger,
 * delegation ledger and the main ledger all bind the exact same text/fields.
 */

import { createHash } from "node:crypto"

import { canonicalJson, WATCH_CORRECTION_TERMS } from "../domain/watch.ts"

export function correctionTermsDigestFor(input: {
  readonly initiatorSessionID: string
  readonly targetSessionID: string
  readonly goal: string
  readonly generation: number
  readonly deployment: string
}): string {
  return createHash("sha256")
    .update(
      canonicalJson([
        WATCH_CORRECTION_TERMS,
        input.deployment,
        input.initiatorSessionID,
        input.targetSessionID,
        input.goal,
        input.generation,
      ]),
    )
    .digest("hex")
}
