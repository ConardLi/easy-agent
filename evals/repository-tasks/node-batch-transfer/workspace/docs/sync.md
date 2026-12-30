# Batch sync

A request that is an array is one simultaneous transfer batch. The empty array is a successful no-op. Every entry is a move. The state is valid at the start, with a unique bin per (sku, site) pair and globally unique move IDs in the journal. Quantities and reservations are nonnegative integers. All intermediate totals fit in safe integers.

## Validation

Handle moves in input order. Stop at the first row-level failure, checking these rules in order within that row.

1. INVALID — the move must be a plain JSON object with nonempty strings id, sku, from and to, different endpoints and a positive safe integer qty. Ignore extra fields. Identifiers are opaque and case-sensitive. No trimming, splitting or number coercion.
2. CONFLICT — an ID in the journal or earlier in this batch may recur only if all five canonical fields are identical. A matching repeat counts as a replay and has no stock effect. Historical replays need no further checks, even when a site has since been retired.
3. UNKNOWN — both sites must have a bin for this SKU. Never create a bin.

For a row failure return exactly `{"ok":false,"code":"CONFLICT","index":2}` with the applicable code and zero-based index. Never include index on a single request.

## Settlement

After all rows validate, compute each bin's final quantity from its starting quantity plus inbound minus outbound units for new moves only. Transfers in the same batch can fund one another. Reserved units are unavailable. If any final quantity falls below its reservation, reject the whole batch with `{"ok":false,"code":"SHORT"}` and no index.

On success update stock and append one journal record per new ID, in first-seen order, containing only the five canonical fields. Return exactly `{"ok":true,"applied":["m1","m2"],"replayed":["m1"]}`. List applied IDs in first-seen order and replayed IDs in encounter order, one entry per repeated occurrence. This also covers a fully replayed batch.
