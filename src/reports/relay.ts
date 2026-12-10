import { byKey, type Policy } from "../custody/policy.js";
import type { Decision, Item, Replay, RelayStatus } from "../custody/replay.js";
import { allCounterViews, type ClaimCounter } from "./inventory.js";

/** One real desk/zone with its live stock and the boxes currently on it.
 * `free` is the number of slots still usable right now; for the destination
 * tent this is the same pool ordinary van unloads draw from. */
export interface RelaySiteView {
  kind: "origin" | "van" | "tent" | "transfer";
  id: string;
  limit: number;
  used: number;
  free: number;
  maxUsed: number;
  boxes: string[];
}

export interface ClaimableGroup {
  tent: string;
  wave: string;
  boxes: string[];
}

export interface BoxTrace {
  box: string;
  wave: string;
  current: Item["location"] | null;
  chain: Decision[];
}

export interface RelayBoard {
  at: number | null;
  sites: RelaySiteView[];
  lanes: RelayStatus[];
  claimStates: ClaimCounter[];
  claimable: ClaimableGroup[];
  /** Boxes still sitting in a closed source tent that no send record ever
   * moved: the oversized/stay-behind group must keep being listed there. */
  staying: { tent: string; boxes: string[] }[];
}

function siteBoxes(replay: Replay): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const item of replay.active) {
    const loc = item.location;
    if (loc.kind === "claimed" || loc.kind === "cancelled") continue;
    const key = loc.kind + "/" + loc.id;
    const list = grouped.get(key) ?? [];
    list.push(item.id);
    grouped.set(key, list);
  }
  for (const list of grouped.values()) list.sort(byKey);
  return grouped;
}

/** The combined duty view: source tents, inter-tent transit lanes and the
 * receiving tents share one honest capacity picture. `at` cuts the replay and
 * the claim window evaluation; omit it for the final custody state. */
export function relayBoard(policy: Policy, replay: Replay, at?: number): RelayBoard {
  const boxesBySite = siteBoxes(replay);
  const sites: RelaySiteView[] = replay.capacity.map(row => {
    const boxes = boxesBySite.get(row.kind + "/" + row.site) ?? [];
    return {
      kind: row.kind, id: row.site, limit: row.limit, used: row.count,
      free: Math.max(0, row.limit - row.count), maxUsed: row.maxUsed, boxes,
    };
  }).sort((a, b) => byKey(a.kind, b.kind) || byKey(a.id, b.id));

  const claimStates = at === undefined ? [] : allCounterViews(policy, replay, at);
  const claimableMap = new Map<string, ClaimableGroup>();
  for (const row of claimStates) {
    if (row.state !== "collect") continue;
    const group = claimableMap.get(row.where) ?? { tent: row.where, wave: row.wave, boxes: [] };
    group.boxes.push(row.box);
    claimableMap.set(row.where, group);
  }
  const claimable = [...claimableMap.values()]
    .map(group => ({ ...group, boxes: group.boxes.sort(byKey) }))
    .sort((a, b) => byKey(a.tent, b.tent) || byKey(a.wave, b.wave));

  // Boxes with no accepted send record never entered the handover pipeline;
  // the oversized stay-behind group therefore remains pinned to its original
  // tent and must never be advertised at the receiving tent.
  const sentBoxes = new Set(
    replay.decisions
      .filter(decision => decision.kind === "transfer" && decision.accepted)
      .map(decision => decision.box),
  );
  const staying: { tent: string; boxes: string[] }[] = policy.transfers.map(lane => {
    const list = (boxesBySite.get("tent/" + lane.from) ?? []).filter(box => !sentBoxes.has(box));
    return { tent: lane.from, boxes: list };
  }).filter(group => group.boxes.length > 0);

  return { at: at ?? null, sites, lanes: replay.relays, claimStates, claimable, staying };
}

/** Restrict the board to one lane plus its source/transit/destination sites. */
export function focusLane(board: RelayBoard, laneId: string): RelayBoard {
  const lane = board.lanes.find(row => row.lane === laneId);
  if (!lane) throw new Error("unknown transfer lane " + laneId);
  const keep = new Set(["transfer/" + lane.lane, "tent/" + lane.from, "tent/" + lane.to]);
  return {
    ...board,
    lanes: board.lanes.filter(row => row.lane === laneId),
    sites: board.sites.filter(site => keep.has(site.kind + "/" + site.id)),
    claimable: board.claimable.filter(group => group.tent === lane.to),
    staying: board.staying.filter(group => group.tent === lane.from),
  };
}

/** Follow one box through every accepted and rejected action to its current
 * location; each decision carries its original record span for byte read-back. */
export function traceBox(replay: Replay, box: string): BoxTrace {
  const chain = replay.decisions.filter(row => row.box === box);
  if (chain.length === 0) throw new Error("no recorded activity for box");
  const item = replay.active.find(row => row.id === box);
  return { box, wave: item?.wave ?? "", current: item?.location ?? null, chain };
}

/** Alias used by callers that name the feature after the business action. */
export const transferBoard = relayBoard;
export const traceTransfer = traceBox;
