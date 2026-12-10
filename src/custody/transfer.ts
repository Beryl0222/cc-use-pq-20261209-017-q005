/**
 * Tent-to-tent transfer facade. The rules live in policy.ts (lane parsing and
 * kind vocabulary), replay.ts (the two-sided state transitions and lane
 * statuses) and reports/relay.ts (the duty board and action trace); this
 * module re-exports that surface under the transfer domain name.
 */
export { canonicalKind, parsePolicy, type TransferLane } from "./policy.js";
export type { RelayStatus, Decision, Item, Replay } from "./replay.js";
export { relayBoard, transferBoard, focusLane, traceBox, traceTransfer } from "../reports/relay.js";
