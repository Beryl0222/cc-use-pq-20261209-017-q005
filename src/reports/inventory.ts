import { byKey, type Policy } from "../custody/policy.js";
import type { Decision, Item, Replay } from "../custody/replay.js";

export interface WaveTally {
  wave: string;
  received: number;
  atOrigin: number;
  loaded: number;
  atTent: number;
  inTransfer?: number;
  claimed: number;
  cancelled: number;
}

export interface Journey {
  run: string;
  van: string;
  tent: string;
  loaded: number;
  unloaded: number;
  inTransit: string[];
  delivered: string[];
}

export interface RelayTally {
  lane: string;
  from: string;
  to: string;
  sent: number;
  received: number;
  inTransit: string[];
  waiting: string[];
  delivered: string[];
}

export interface Inventory {
  waves: WaveTally[];
  journeys: Journey[];
  relays: RelayTally[];
  failureReasons: { reason: string; count: number }[];
  remaining: number;
  closed: number;
}

function blankWave(wave: string): WaveTally {
  return { wave, received: 0, atOrigin: 0, loaded: 0, atTent: 0, claimed: 0, cancelled: 0 };
}

function addBoxes(items: Item[], waves: Map<string, WaveTally>): void {
  for (const box of items) {
    const tally = waves.get(box.wave);
    if (!tally) {
      throw new Error("unknown wave in the inventory: " + box.wave);
    }
    tally.received++;
    switch (box.location.kind) {
      case "origin": tally.atOrigin++; break;
      case "van": tally.loaded++; break;
      case "tent": tally.atTent++; break;
      case "transfer": tally.inTransfer = (tally.inTransfer ?? 0) + 1; break;
      case "claimed": tally.claimed++; break;
      case "cancelled": tally.cancelled++; break;
    }
  }
}

function tallyRelays(policy: Policy, decisions: Decision[]): RelayTally[] {
  const relays = policy.transfers.map(lane => ({
    lane: lane.id, from: lane.from, to: lane.to, sent: 0, received: 0,
    inTransit: [] as string[], waiting: [] as string[], delivered: [] as string[],
    open: new Set<string>(),
  }));
  const byLane = new Map(relays.map(item => [item.lane, item]));
  const lastReceive = new Map<string, Decision>();
  for (const decision of decisions) {
    if (decision.kind === "transfer" && decision.accepted && decision.current?.kind === "transfer") {
      const relay = byLane.get(decision.current.lane);
      if (relay) {
        relay.sent++;
        relay.open.add(decision.box);
        relay.inTransit.push(decision.box);
      }
    } else if (decision.kind === "transferReceive") {
      lastReceive.set(decision.box, decision);
      if (decision.accepted && decision.from?.kind === "transfer") {
        const relay = byLane.get(decision.from.lane);
        if (relay) {
          relay.received++;
          relay.open.delete(decision.box);
          const index = relay.inTransit.indexOf(decision.box);
          if (index >= 0) relay.inTransit.splice(index, 1);
          relay.delivered.push(decision.box);
        }
      }
    }
  }
  for (const relay of relays) {
    relay.inTransit.sort(byKey);
    relay.delivered.sort(byKey);
    relay.waiting = [...relay.open]
      .filter(box => {
        const last = lastReceive.get(box);
        return Boolean(last && !last.accepted && last.reason === "capacity");
      })
      .sort(byKey);
    if (relay.sent !== relay.received + relay.inTransit.length) {
      throw new Error("transfer lane movement total does not balance: " + relay.lane);
    }
  }
  return relays.map(({ lane, from, to, sent, received, inTransit, waiting, delivered }) =>
    ({ lane, from, to, sent, received, inTransit, waiting, delivered }));
}

function tallyJourneys(policy: Policy, decisions: Decision[]): Journey[] {
  const journeys = policy.runs.map(run => ({
    run: run.id, van: run.van, tent: run.tent, loaded: 0, unloaded: 0,
    inTransit: [] as string[], delivered: [] as string[],
  }));
  const byRun = new Map(journeys.map(item => [item.run, item]));
  const inVan = new Map(journeys.map(item => [item.run, new Set<string>()]));
  for (const decision of decisions) {
    if (!decision.accepted) continue;
    const after = decision.current;
    const before = decision.from;
    if (decision.kind === "load" && after?.kind === "van") {
      const journey = byRun.get(after.run)!;
      journey.loaded++;
      inVan.get(after.run)!.add(decision.box);
    } else if (decision.kind === "unload" && before?.kind === "van") {
      const journey = byRun.get(before.run)!;
      if (!inVan.get(before.run)!.delete(decision.box)) {
        throw new Error("unload does not follow load: " + decision.box);
      }
      journey.unloaded++;
      journey.delivered.push(decision.box);
    }
  }
  for (const journey of journeys) {
    journey.inTransit = [...inVan.get(journey.run)!].sort(byKey);
    journey.delivered.sort(byKey);
    if (journey.loaded !== journey.unloaded + journey.inTransit.length) {
      throw new Error("journey movement total does not balance");
    }
  }
  return journeys;
}

function verifyStock(replay: Replay): void {
  const expected = new Map(replay.capacity.map(row => [row.kind + "/" + row.site, 0]));
  for (const item of replay.active) {
    const loc = item.location;
    if (loc.kind === "cancelled" || loc.kind === "claimed") continue;
    const key = loc.kind + "/" + loc.id;
    const count = expected.get(key);
    if (count === undefined) {
      throw new Error("item in unknown desk");
    }
    expected.set(key, count + 1);
  }
  for (const row of replay.capacity) {
    if (row.count !== expected.get(row.kind + "/" + row.site) || row.maxUsed < row.count || row.maxUsed > row.limit) {
      throw new Error("stock disagrees with replayed movements");
    }
  }
}

export function inventory(policy: Policy, replay: Replay): Inventory {
  verifyStock(replay);
  const phases = new Map(policy.waves.map(wave => [wave.id, blankWave(wave.id)]));
  addBoxes(replay.active, phases);
  let remaining = 0;
  let closed = 0;
  for (const wave of phases.values()) {
    remaining += wave.atOrigin + wave.loaded + wave.atTent + (wave.inTransfer ?? 0);
    closed += wave.claimed + wave.cancelled;
  }
  const reasons = new Map<string, number>();
  for (const rejected of replay.decisions.filter(row => !row.accepted)) {
    reasons.set(rejected.reason, (reasons.get(rejected.reason) ?? 0) + 1);
  }
  const failureReasons = [...reasons.entries()].sort(([a], [b]) => byKey(a, b))
    .map(([reason, count]) => ({ reason, count }));
  return { waves: [...phases.values()], journeys: tallyJourneys(policy, replay.decisions),
    relays: tallyRelays(policy, replay.decisions), failureReasons, remaining, closed };
}

export interface ClaimCounter {
  box: string;
  wave: string;
  where: string;
  state: "collect" | "call_dispatch" | "not_departed" | "claim_closed" | "already_returned" | "transferring";
  at: number;
  lane?: string;
  waiting?: boolean;
}

function waitingBoxes(replay: Replay): Set<string> {
  const lastReceive = new Map<string, Decision>();
  for (const decision of replay.decisions) {
    if (decision.kind === "transferReceive") lastReceive.set(decision.box, decision);
  }
  return new Set(replay.active
    .filter(box => box.location.kind === "transfer")
    .filter(box => {
      const last = lastReceive.get(box.id);
      return Boolean(last && !last.accepted && last.reason === "capacity");
    })
    .map(box => box.id));
}

export function counterView(policy: Policy, replay: Replay, wave: string, at: number): ClaimCounter[] {
  const cut = policy.waves.find(item => item.id === wave);
  if (!cut) {
    throw new Error("unknown pickup wave");
  }
  const waiting = waitingBoxes(replay);
  return replay.active.filter(box => box.wave === wave).map(box => {
    const where = box.location;
    let state: ClaimCounter["state"];
    let lane: string | undefined;
    let isWaiting: boolean | undefined;
    if (where.kind === "cancelled" || where.kind === "claimed") {
      state = "already_returned";
    } else if (where.kind === "origin") {
      state = "not_departed";
    } else if (where.kind === "van") {
      state = "call_dispatch";
    } else if (where.kind === "transfer") {
      state = "transferring";
      lane = where.lane;
      isWaiting = waiting.has(box.id);
    } else {
      state = at < cut.pickup.first || at >= cut.pickup.until ? "claim_closed" : "collect";
    }
    return { box: box.id, wave: cut.id, where: where.id, state, at, ...(lane ? { lane, waiting: isWaiting } : {}) };
  });
}

/** Claim state for every wave at one as-of time; the duty board groups the
 * `collect` rows by the tent that currently holds the box. */
export function allCounterViews(policy: Policy, replay: Replay, at: number): ClaimCounter[] {
  return policy.waves.flatMap(wave => counterView(policy, replay, wave.id, at));
}
