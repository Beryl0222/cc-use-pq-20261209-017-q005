export const END_OF_DAY = 86_400_000;
const idPattern = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

export function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(name + " must be an object");
  }
  return value as Record<string, unknown>;
}

export function fields(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(name + " has unknown field " + key);
    }
  }
}

export function key(value: unknown, name: string): string {
  if (typeof value !== "string" || !idPattern.test(value)) {
    throw new Error(name + " must be a short archive identifier");
  }
  return value;
}

export function whole(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " must be an integer within limits");
  }
  return value;
}

function list(value: unknown, name: string, max = 512): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > max) {
    throw new Error(name + " must contain a bounded nonempty list");
  }
  return value;
}

function ordered<T>(values: T[], identity: (value: T) => string, where: string): T[] {
  if (new Set(values.map(identity)).size !== values.length) {
    throw new Error("duplicate " + where);
  }
  return values.sort((a, b) => byKey(identity(a), identity(b)));
}

export const byKey = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

export interface Window {
  first: number;
  until: number;
}
interface Desk {
  id: string;
  capacity: number;
}
export interface Wave {
  id: string;
  checkIn: Window;
  pickup: Window;
  origin: string;
}
export interface Run {
  id: string;
  van: string;
  tent: string;
  waves: string[];
  loading: Window;
  dropoff: Window;
}
export const moveKinds = ["receive", "load", "unload", "claim", "cancel", "transfer", "transferReceive"] as const;
export type MoveKind = typeof moveKinds[number];

/**
 * Tent-to-tent handover vocabulary. The canonical kinds are `transfer`
 * (the closed source tent sends a bag into the inter-tent transit lane) and
 * `transferReceive` (the receiving tent confirms the bag into its own
 * stock). Several synonyms are accepted from independently filed originals
 * so that the two sides can be supplied by different crews and chunks.
 */
const kindAliases: Record<string, MoveKind> = {
  receive: "receive",
  load: "load",
  unload: "unload",
  claim: "claim",
  cancel: "cancel",
  transfer: "transfer",
  transfersend: "transfer",
  transfer_send: "transfer",
  transferout: "transfer",
  transfer_out: "transfer",
  send: "transfer",
  sendout: "transfer",
  send_out: "transfer",
  dispatch: "transfer",
  despatch: "transfer",
  handover: "transfer",
  hand_over: "transfer",
  handoff: "transfer",
  hand_off: "transfer",
  relay: "transfer",
  relaysend: "transfer",
  relay_send: "transfer",
  forward: "transfer",
  tenttransfer: "transfer",
  tent_transfer: "transfer",
  transferreceive: "transferReceive",
  transfer_receive: "transferReceive",
  transferin: "transferReceive",
  transfer_in: "transferReceive",
  receiveTransfer: "transferReceive",
  receive_transfer: "transferReceive",
  receivetransfer: "transferReceive",
  accept: "transferReceive",
  accepttransfer: "transferReceive",
  accept_transfer: "transferReceive",
  receivetransferin: "transferReceive",
  receivehandover: "transferReceive",
  receive_handover: "transferReceive",
  handoverreceive: "transferReceive",
  handover_receive: "transferReceive",
  handoffreceive: "transferReceive",
  handoff_receive: "transferReceive",
  relayreceive: "transferReceive",
  relay_receive: "transferReceive",
  receiverelay: "transferReceive",
  receive_relay: "transferReceive",
  transferintake: "transferReceive",
  transfer_intake: "transferReceive",
  intakeTransfer: "transferReceive",
  intake_transfer: "transferReceive",
  arrive: "transferReceive",
  arrival: "transferReceive",
  receipt: "transferReceive",
};

export function canonicalKind(value: unknown): MoveKind | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const direct = kindAliases[normalized];
  if (direct) return direct;
  const compact = normalized.replace(/_/g, "");
  return kindAliases[compact] ?? null;
}

export interface TeamRule {
  team: string;
  actions: MoveKind[];
}

export interface TransferLane {
  id: string;
  from: string;
  to: string;
  capacity: number;
  send?: Window;
  receive?: Window;
  common?: Window;
}

export interface Policy {
  label: string;
  origin: Desk[];
  vans: Desk[];
  tents: Desk[];
  transfers: TransferLane[];
  waves: Wave[];
  runs: Run[];
  requiredTeams: string[];
  teamRules?: TeamRule[];
}

function window(val: unknown, name: string): Window {
  const v = record(val, name);
  fields(v, ["first", "until"], name);
  const first = whole(v.first, name + " first", 0, END_OF_DAY - 1);
  return { first, until: whole(v.until, name + " until", first + 1, END_OF_DAY) };
}

function desks(values: unknown, label: string): Desk[] {
  return ordered(list(values, label).map(value => {
    const v = record(value, label);
    fields(v, ["id", "capacity"], label);
    return { id: key(v.id, label + " ID"), capacity: whole(v.capacity, label + " capacity", 1, 30_000) };
  }), row => row.id, label);
}

function wave(value: unknown, known: Set<string>): Wave {
  const v = record(value, "wave");
  fields(v, ["id", "checkIn", "pickup", "origin"], "wave");
  const origin = key(v.origin, "origin");
  if (!known.has(origin)) {
    throw new Error("wave origin is unregistered");
  }
  const checkIn = window(v.checkIn, "checkIn");
  const pickup = window(v.pickup, "pickup");
  if (pickup.first < checkIn.until) {
    throw new Error("wave pickup overlaps check-in");
  }
  return { id: key(v.id, "wave"), checkIn, pickup, origin };
}

function route(value: unknown, known: Policy): Run {
  const v = record(value, "route");
  fields(v, ["id", "van", "tent", "waves", "loading", "dropoff"], "route");
  const van = key(v.van, "van");
  const tent = key(v.tent, "tent");
  if (!known.vans.some(row => row.id === van) || !known.tents.some(row => row.id === tent)) {
    throw new Error("route does not identify registered endpoints");
  }
  const waves = ordered(list(v.waves, "route waves").map(w => key(w, "wave ID")), x => x, "route wave");
  if (waves.some(w => !known.waves.some(row => row.id === w))) {
    throw new Error("route references nonexistent wave");
  }
  const loading = window(v.loading, "loading");
  const dropoff = window(v.dropoff, "dropoff");
  if (dropoff.first < loading.until) {
    throw new Error("route loading and unloading windows overlap");
  }
  return { id: key(v.id, "route"), van, tent, waves, loading, dropoff };
}

function readTeamRules(value: unknown, requiredTeams: string[]): TeamRule[] {
  const roles = list(value, "team rules").map(value => {
    const row = record(value, "team rule");
    fields(row, ["team", "actions"], "team rule");
    const team = key(row.team, "rule team");
    if (!requiredTeams.includes(team)) {
      throw new Error("rule refers to a team outside the shift");
    }
    const actions = [...new Set(list(row.actions, "allowed actions", moveKinds.length + 14).map(action => {
      const kind = canonicalKind(action);
      if (!kind || !moveKinds.includes(kind)) {
        throw new Error("unknown movement in a team rule");
      }
      return kind;
    }))].sort((a, b) => byKey(a, b));
    return { team, actions };
  });
  if (roles.length !== requiredTeams.length) {
    throw new Error("team rules must cover every required team");
  }
  return ordered(roles, row => row.team, "team rule");
}

function optionalWindow(value: unknown, name: string): Window | undefined {
  if (value === undefined) return undefined;
  return window(value, name);
}

function firstString(row: Record<string, unknown>, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = row[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

const laneFromFields = ["from", "source", "origin", "fromTent", "sourceTent", "start"] as const;
const laneToFields = ["to", "target", "destination", "toTent", "dest", "tent", "end"] as const;
const laneCapacityFields = ["capacity", "limit", "slots", "positions"] as const;
const laneSectionAliases = ["transfers", "relays", "handovers", "handoffs", "transferRoutes",
  "tentTransfers", "relayRoutes", "handoffRoutes"] as const;

function transferLanes(value: unknown, tents: Set<string>): TransferLane[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 512) {
    throw new Error("transfers must be a bounded list");
  }
  return ordered(value.map(item => {
    const v = record(item, "transfer lane");
    fields(v, ["id", ...laneFromFields, ...laneToFields, ...laneCapacityFields,
      "sendWindow", "receiveWindow", "send", "receive", "window"], "transfer lane");
    const id = key(v.id, "transfer lane id");
    const from = key(firstString(v, laneFromFields), "transfer lane source tent");
    const to = key(firstString(v, laneToFields), "transfer lane destination tent");
    if (!tents.has(from) || !tents.has(to)) {
      throw new Error("transfer lane endpoints must be registered tents");
    }
    if (from === to) {
      throw new Error("transfer lane must connect distinct tents");
    }
    let capacity = 30_000;
    for (const name of laneCapacityFields) {
      const raw = v[name];
      if (raw === undefined) continue;
      capacity = typeof raw === "number"
        ? whole(raw, "transfer lane capacity", 1, 30_000)
        : whole(Number(raw), "transfer lane capacity", 1, 30_000);
      break;
    }
    const common = optionalWindow(v.window, "transfer window");
    const sendOnly = optionalWindow(v.sendWindow ?? v.send, "transfer send window");
    const receiveOnly = optionalWindow(v.receiveWindow ?? v.receive, "transfer receive window");
    const lane: TransferLane = { id, from, to, capacity };
    if (common) lane.common = common;
    if (sendOnly || common) lane.send = sendOnly ?? common;
    if (receiveOnly || common) lane.receive = receiveOnly ?? common;
    return lane;
  }), row => row.id, "transfer lane");
}

function readTransferSection(v: Record<string, unknown>): unknown {
  const present = laneSectionAliases.filter(name => v[name] !== undefined);
  if (present.length === 0) return undefined;
  if (present.length > 1) {
    throw new Error("policy declares more than one tent-transfer section: " + present.join(", "));
  }
  return v[present[0]!];
}

export function parsePolicy(value: unknown): Policy {
  const v = record(value, "policy");
  fields(v, ["label", "origin", "vans", "tents", "waves", "runs", "requiredTeams", "teamRules",
    ...laneSectionAliases], "policy");
  const origin = desks(v.origin, "origin");
  const names = new Set(origin.map(row => row.id));
  const tentRows = desks(v.tents, "tent");
  const tentNames = new Set(tentRows.map(row => row.id));
  const transfers = transferLanes(readTransferSection(v), tentNames);
  const p: Policy = {
    label: key(v.label, "policy label"), origin, vans: desks(v.vans, "van"), tents: tentRows,
    transfers,
    waves: ordered(list(v.waves, "waves").map(item => wave(item, names)), row => row.id, "wave"),
    runs: [],
    requiredTeams: ordered(list(v.requiredTeams, "teams").map(t => key(t, "team")), x => x, "team"),
  };
  p.runs = ordered(list(v.runs, "runs").map(item => route(item, p)), row => row.id, "route");
  if (v.teamRules !== undefined) {
    p.teamRules = readTeamRules(v.teamRules, p.requiredTeams);
  }
  const ranges = new Map<string, Run[]>();
  for (const run of p.runs) {
    const bucket = ranges.get(run.van) ?? [];
    bucket.push(run);
    ranges.set(run.van, bucket);
  }
  for (const runs of ranges.values()) {
    runs.sort((a, b) => a.loading.first - b.loading.first);
    for (let i = 1; i < runs.length; i++) {
      if (runs[i].loading.first < runs[i - 1].dropoff.until) {
        throw new Error("same van has overlapping runs");
      }
    }
  }
  return p;
}

export function includesTime(window: Window, at: number): boolean {
  return window.first <= at && at < window.until;
}
