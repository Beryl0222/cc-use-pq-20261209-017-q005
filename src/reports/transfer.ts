/**
 * Tent-to-tent transfer reports. The canonical implementation lives in
 * ./relay.js; this module exposes the same board and trace under the
 * transfer-oriented names used by the desk vocabulary.
 */
export {
  relayBoard,
  transferBoard,
  focusLane,
  traceBox,
  traceTransfer,
  type RelayBoard,
  type RelaySiteView,
  type ClaimableGroup,
  type BoxTrace,
} from "./relay.js";
