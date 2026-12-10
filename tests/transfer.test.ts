import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parsePolicy } from "../src/custody/policy.js";
import { ArchiveReader, encodeArchive, type Archive } from "../src/intake/archive.js";
import { report, hashReport, issue, verify } from "../src/reports/snapshot.js";
import { relayBoard, focusLane, traceBox } from "../src/reports/relay.js";
import { readSurvey, reconcileSurvey } from "../src/reports/survey.js";

/** Self-contained archive helpers (mirror tests/data.ts without coupling to
 * the shared fixture helper so this feature test stands alone). */
type Row = Record<string, unknown> & { box: string; at: number };
function tape(team: string, rows: Row[], batch = "BatchOne", shift = "RelayDay"): Buffer {
  return encodeArchive({ shift, team, batch }, rows.map((row, i) => ({ ...row, seq: i + 1 })));
}
function readTape(label: string, data: Buffer, widths: number[] = [65536]): Archive {
  const reader = new ArchiveReader(label);
  for (let offset = 0, cursor = 0; offset < data.length; cursor++) {
    const next = offset + widths[cursor % widths.length]!;
    reader.push(data.subarray(offset, next));
    offset = next;
  }
  return reader.finish();
}

const window = (first: number, until: number) => ({ first, until });

const transferPolicy = {
  label: "RelayDay",
  origin: [{ id: "GateOne", capacity: 5 }],
  vans: [{ id: "VanOld", capacity: 4 }, { id: "VanNew", capacity: 2 }],
  tents: [{ id: "TentOld", capacity: 4 }, { id: "TentNew", capacity: 2 }],
  transfers: [{ id: "Lane1", from: "TentOld", to: "TentNew", capacity: 10 }],
  waves: [{ id: "WaveEarly", origin: "GateOne", checkIn: window(0, 20), pickup: window(40, 120) }],
  runs: [
    { id: "RouteOld", van: "VanOld", tent: "TentOld", waves: ["WaveEarly"], loading: window(10, 20), dropoff: window(20, 30) },
    { id: "RouteNew", van: "VanNew", tent: "TentNew", waves: ["WaveEarly"], loading: window(12, 22), dropoff: window(22, 32) },
  ],
  requiredTeams: ["Intake", "Transit", "Counter", "RelaySend", "RelayRecv"],
};

const receive = (box: string, at: number, stub = "Stub" + box): Row =>
  ({ kind: "receive", box, at, wave: "WaveEarly", origin: "GateOne", stub });
const load = (box: string, at: number, run = "RouteOld"): Row => ({ kind: "load", box, at, run });
const unload = (box: string, at: number, run = "RouteOld", tent = "TentOld"): Row =>
  ({ kind: "unload", box, at, run, tent });
const claim = (box: string, at: number, tent = "TentNew", stub = "Stub" + box): Row =>
  ({ kind: "claim", box, at, tent, stub });
const send = (box: string, at: number, lane = "Lane1", from = "TentOld"): Row =>
  ({ kind: "transfer", box, at, lane, from });
const transferReceive = (box: string, at: number, lane = "Lane1", tent = "TentNew"): Row =>
  ({ kind: "transferReceive", box, at, lane, tent });

/** The full two-side story: Norm1 keeps filling TentNew from its original van
 * route; Big1 gets in; Big2 is refused for lack of a slot, waits, and is
 * received again after Norm1 is claimed; Stay1 never leaves TentOld. */
function scenarioTapes() {
  return {
    Gate: tape("Intake", [receive("Big1", 1), receive("Big2", 2), receive("Stay1", 3), receive("Norm1", 4)], "BatchOne"),
    Lorry: tape("Transit", [
      load("Big1", 11), load("Big2", 12), load("Stay1", 13), load("Norm1", 14, "RouteNew"),
      unload("Big1", 21), unload("Big2", 22), unload("Stay1", 23),
      unload("Norm1", 25, "RouteNew", "TentNew"),
    ], "BatchOne"),
    Send: tape("RelaySend", [send("Big1", 30), send("Big2", 31)], "SendBatch"),
    Recv1: tape("RelayRecv", [transferReceive("Big1", 35), transferReceive("Big2", 36)], "RecvBatch1"),
    Desk: tape("Counter", [claim("Norm1", 50, "TentNew", "StubNorm1")], "BatchOne"),
    Recv2: tape("RelayRecv", [transferReceive("Big2", 55)], "RecvBatch2"),
  };
}

function assembled(widths: number[] = [65536], extra: { label: string; tape: Buffer; widths?: number[] }[] = []) {
  const tapes = scenarioTapes();
  const archives = Object.entries(tapes).map(([label, tape]) => readTape(label, tape, widths));
  for (const row of extra) archives.push(readTape(row.label, row.tape, row.widths ?? widths));
  return archives;
}

test("policy accepts tent-transfer lanes and the synonym sections and actions", () => {
  const parsed = parsePolicy(transferPolicy);
  assert.equal(parsed.transfers[0]?.id, "Lane1");
  assert.deepEqual([parsed.transfers[0]?.from, parsed.transfers[0]?.to, parsed.transfers[0]?.capacity],
    ["TentOld", "TentNew", 10]);
  const aliasPolicy = parsePolicy({
    ...transferPolicy,
    transfers: undefined,
    relays: [{ id: "Lane2", source: "TentOld", destination: "TentNew", limit: 7 }],
    teamRules: [
      { team: "Intake", actions: ["receive", "cancel"] },
      { team: "Transit", actions: ["load", "unload"] },
      { team: "Counter", actions: ["claim"] },
      { team: "RelaySend", actions: ["dispatch", "send"] },
      { team: "RelayRecv", actions: ["accept", "receiveTransfer"] },
    ],
  });
  assert.equal(aliasPolicy.transfers[0]?.capacity, 7);
  assert.deepEqual(aliasPolicy.teamRules?.find(r => r.team === "RelaySend")?.actions, ["transfer"]);
  assert.deepEqual(aliasPolicy.teamRules?.find(r => r.team === "RelayRecv")?.actions, ["transferReceive"]);
  assert.throws(() => parsePolicy({ ...transferPolicy, transfers: [{ id: "X", from: "TentOld", to: "Ghost" }] }),
    /registered tents/);
  assert.throws(() => parsePolicy({ ...transferPolicy, transfers: [{ id: "X", from: "TentOld", to: "TentOld" }] }),
    /distinct tents/);
  assert.throws(() => parsePolicy({
    ...transferPolicy,
    teamRules: [
      { team: "Intake", actions: ["bogus"] }, { team: "Transit", actions: ["load"] },
      { team: "Counter", actions: ["claim"] }, { team: "RelaySend", actions: ["transfer"] },
      { team: "RelayRecv", actions: ["transferReceive"] },
    ],
  }), /unknown movement/);
});

test("wire reader normalizes alias transfer vocabulary and keeps strict unknown kinds", () => {
  const aliasTape = encodeArchive({ shift: "RelayDay", team: "RelaySend", batch: "Alias" }, [
    { kind: "dispatch", box: "Alias1", at: 30, seq: 1, handoff: "Lane1", source: "TentOld" },
    { kind: "accept", box: "Alias1", at: 35, seq: 2, lane: "Lane1", target: "TentNew" },
    { kind: "receive", box: "Shim", at: 36, seq: 3, lane: "Lane1", tent: "TentNew" },
  ]);
  const reader = new ArchiveReader("Alias");
  reader.push(aliasTape);
  const archive = reader.finish();
  assert.equal(archive.complete, true, JSON.stringify(archive.faults));
  assert.deepEqual(archive.rows.map(r => [r.kind, (r as { lane?: string }).lane]),
    [["transfer", "Lane1"], ["transferReceive", "Lane1"], ["transferReceive", "Lane1"]]);
  assert.equal((archive.rows[0] as { from: string }).from, "TentOld");
  assert.equal((archive.rows[1] as { tent: string }).tent, "TentNew");
  assert.throws(() => encodeArchive({ shift: "RelayDay", team: "X", batch: "B" },
    [{ kind: "teleport", box: "X", at: 1, seq: 1 }]), /unsupported movement/);
});

test("two-sided transfer shares destination capacity, queues waiters and converges after retry", () => {
  // Cut at 40: Big1 has landed, Big2's receipt hit full TentNew and waits;
  // Norm1's later claim (in the Counter archive) is beyond the cutoff.
  const waiting = report(transferPolicy, assembled([65536]).filter(a => a.input !== "Recv2"), 40);
  assert.equal(waiting.result.ready, true);
  const reasons = waiting.result.decisions.map(d => [d.kind, d.box, d.accepted, d.reason]);
  assert.ok(reasons.some(([k, b, ok, r]) => k === "transfer" && b === "Big1" && ok));
  assert.ok(reasons.some(([k, b, ok, r]) => k === "transferReceive" && b === "Big2" && !ok && r === "capacity"));
  const big2 = waiting.result.active.find(i => i.id === "Big2")!;
  assert.deepEqual(big2.location, { kind: "transfer", id: "Lane1", lane: "Lane1" });
  const lane = waiting.result.relays[0]!;
  assert.deepEqual([lane.sent, lane.received, lane.inTransit, lane.waiting],
    [2, 1, ["Big2"], ["Big2"]]);
  const newTent = waiting.result.capacity.find(c => c.site === "TentNew")!;
  assert.deepEqual([newTent.count, newTent.limit], [2, 2]);
  const oldTent = waiting.result.capacity.find(c => c.site === "TentOld")!;
  assert.equal(oldTent.count, 1);
  const boardAt40 = relayBoard(waiting.policy, waiting.result, 40);
  assert.deepEqual(boardAt40.claimable.map(g => [g.tent, g.boxes]),
    [["TentNew", ["Big1", "Norm1"]], ["TentOld", ["Stay1"]]]);
  const big2State = boardAt40.claimStates.find(r => r.box === "Big2")!;
  assert.equal(big2State.state, "transferring");
  assert.equal(big2State.waiting, true);

  const full = report(transferPolicy, assembled());
  assert.equal(full.result.ready, true);
  assert.deepEqual(full.result.active.map(i => [i.id, i.location.kind, i.location.id]),
    [["Big1", "tent", "TentNew"], ["Big2", "tent", "TentNew"], ["Norm1", "claimed", "TentNew"],
      ["Stay1", "tent", "TentOld"]]);
  const finalLane = full.result.relays[0]!;
  assert.deepEqual([finalLane.sent, finalLane.received, finalLane.inTransit, finalLane.waiting, finalLane.delivered],
    [2, 2, [], [], ["Big1", "Big2"]]);
  const board60 = relayBoard(full.policy, full.result, 60);
  assert.deepEqual(board60.claimable.map(g => [g.tent, g.boxes]),
    [["TentNew", ["Big1", "Big2"]], ["TentOld", ["Stay1"]]]);
  assert.deepEqual(board60.staying, [{ tent: "TentOld", boxes: ["Stay1"] }]);
  const focused = focusLane(board60, "Lane1");
  assert.deepEqual(focused.sites.map(s => s.id).sort(), ["Lane1", "TentNew", "TentOld"]);
});

test("different read chunks and byte-identical duplicate re-sends keep capacity and claimables identical", () => {
  const whole = report(transferPolicy, assembled([65536]));
  const chunked = report(transferPolicy, assembled([1, 3, 37, 65536]));
  assert.equal(hashReport(whole), hashReport(chunked));
  const tapes = scenarioTapes();
  const copies = Object.entries(tapes).map(([label, tape]) =>
    readTape(label + "Copy", tape, [1, 999]));
  const duplicated = report(transferPolicy, [...assembled([4096]), ...copies]);
  assert.equal(duplicated.result.ready, true);
  assert.equal(duplicated.result.inputs.filter(i => i.state === "duplicate").length, 6);
  const snapshot = (r: ReturnType<typeof report>) => ({
    active: r.result.active.map(i => [i.id, i.location]),
    capacity: r.result.capacity,
    relays: r.result.relays,
    waves: r.inventory.waves,
    journeys: r.inventory.journeys,
    relaysTally: r.inventory.relays,
    remaining: r.inventory.remaining,
    claimable: relayBoard(r.policy, r.result, 60).claimable,
  });
  assert.deepEqual(snapshot(whole), snapshot(duplicated));
  assert.deepEqual(snapshot(chunked), snapshot(whole));
});

test("each transfer side may be completed from several sealed originals with the same result", () => {
  const canonical = report(transferPolicy, assembled());
  const tapes = scenarioTapes();
  const splitArchives = [
    readTape("Gate", tapes.Gate),
    readTape("Lorry", tapes.Lorry),
    readTape("Desk", tapes.Desk),
    // Send side split into two originals (different batches, monotonic rows).
    readTape("SendA", tape("RelaySend", [send("Big1", 30)], "SendBatchA")),
    readTape("SendB", tape("RelaySend", [send("Big2", 31)], "SendBatchB")),
    // Receive side split per action, including the capacity rejection then retry.
    readTape("RecvA", tape("RelayRecv", [transferReceive("Big1", 35)], "RecvBatchA")),
    readTape("RecvB", tape("RelayRecv", [transferReceive("Big2", 36)], "RecvBatchB")),
    readTape("RecvC", tape("RelayRecv", [transferReceive("Big2", 55)], "RecvBatchC")),
  ];
  const split = report(transferPolicy, splitArchives);
  assert.equal(split.result.ready, true);
  assert.deepEqual(split.result.active.map(i => [i.id, i.location]),
    canonical.result.active.map(i => [i.id, i.location]));
  assert.deepEqual(split.result.capacity, canonical.result.capacity);
  assert.deepEqual(split.inventory.relays, canonical.inventory.relays);
  assert.deepEqual(relayBoard(split.policy, split.result, 60).claimable,
    relayBoard(canonical.policy, canonical.result, 60).claimable);
  const big2Rejections = split.result.decisions
    .filter(d => d.box === "Big2" && d.kind === "transferReceive" && !d.accepted);
  assert.deepEqual(big2Rejections.map(d => d.reason), ["capacity"]);
});

test("late contradictory corrections are rejected and never evict placed bags", () => {
  const base = report(transferPolicy, assembled());
  // Late re-sends/corrections that contradict the already落位 state of
  // Big1/Big2: every one is a duplicate-side action against a box that is no
  // longer on the lane, so none can move or displace a placed bag.
  const correctionTapes = {
    CorrectSend: tape("RelaySend", [send("Big1", 61), send("Big2", 62)], "CorrectSendBatch"),
    CorrectRecv: tape("RelayRecv", [
      transferReceive("Big1", 60, "Lane1", "TentOld"),
      transferReceive("Big2", 63),
    ], "CorrectRecvBatch"),
  };
  const corrected = report(transferPolicy, [
    ...assembled(),
    readTape("CorrectSend", correctionTapes.CorrectSend),
    readTape("CorrectRecv", correctionTapes.CorrectRecv),
  ]);
  assert.equal(corrected.result.ready, true);
  const late = corrected.result.decisions
    .filter(d => d.evidence.input === "CorrectSend" || d.evidence.input === "CorrectRecv")
    .map(d => [d.box, d.kind, d.accepted, d.reason])
    .sort();
  assert.deepEqual(late, [
    ["Big1", "transfer", false, "expected_source_tent"],
    ["Big1", "transferReceive", false, "expected_transfer"],
    ["Big2", "transfer", false, "expected_source_tent"],
    ["Big2", "transferReceive", false, "expected_transfer"],
  ]);
  assert.deepEqual(corrected.result.active.map(i => [i.id, i.location]),
    base.result.active.map(i => [i.id, i.location]));
  assert.deepEqual(corrected.result.capacity, base.result.capacity);
  assert.deepEqual(relayBoard(corrected.policy, corrected.result, 60).claimable,
    relayBoard(base.policy, base.result, 60).claimable);
  const trace = traceBox(corrected.result, "Big2");
  // Six canonical actions plus the late contradictory receive and send.
  assert.equal(trace.chain.length, 8);
  assert.deepEqual(trace.current, { kind: "tent", id: "TentNew", lane: "Lane1" });
});

test("survey counts the transfer zone and reports cross-site and unknown boxes", () => {
  const waiting = report(transferPolicy, assembled([65536]).filter(a => a.input !== "Recv2"), 40);
  const counts = [
    { kind: "origin", id: "GateOne", sealed: true, boxes: [] },
    { kind: "van", id: "VanOld", sealed: true, boxes: [] },
    { kind: "van", id: "VanNew", sealed: true, boxes: [] },
    { kind: "tent", id: "TentOld", sealed: true, boxes: ["Stay1"] },
    { kind: "tent", id: "TentNew", sealed: true, boxes: ["Big1", "Norm1"] },
    { kind: "transfer", id: "Lane1", sealed: true, boxes: ["Big2"] },
  ];
  const survey = readSurvey({ shift: "RelayDay", at: 40, counts }, waiting.policy);
  const aligned = reconcileSurvey(waiting.policy, waiting.result, survey);
  assert.equal(aligned.status, "aligned");
  assert.deepEqual(aligned.untouched, ["Big1", "Big2", "Norm1", "Stay1"]);
  const mixed = readSurvey({
    shift: "RelayDay", at: 40,
    counts: counts.map(c => c.id === "Lane1" ? { ...c, boxes: ["Big2"] } : c.id === "TentNew"
      ? { ...c, boxes: ["Big1", "Big2", "Norm1", "Ghost"] } : c),
  }, waiting.policy);
  const diff = reconcileSurvey(waiting.policy, waiting.result, mixed);
  assert.equal(diff.status, "has_differences");
  assert.deepEqual(diff.issues.map(i => [i.box, i.status]),
    [["Big2", "multiple_sites"], ["Ghost", "not_registered"]]);
});

test("signed snapshot covers transfer state and verifies against the same originals", () => {
  const view = report(transferPolicy, assembled());
  assert.equal(view.result.ready, true);
  const signed = issue(view);
  assert.equal(signed.boxes.length, 4);
  assert.ok(!JSON.stringify(signed).includes("StubBig"));
  assert.equal(verify(view, signed).valid, true);
  const trace = traceBox(view.result, "Big1");
  assert.deepEqual(trace.chain.filter(d => d.accepted).map(d => d.kind),
    ["receive", "load", "unload", "transfer", "transferReceive"]);
});

test("team rules can authorize only the transfer actions assigned to each crew", () => {
  const blocked = {
    ...transferPolicy,
    teamRules: [
      { team: "Intake", actions: ["receive"] },
      { team: "Transit", actions: ["load", "unload"] },
      { team: "Counter", actions: ["claim"] },
      { team: "RelaySend", actions: ["claim"] },
      { team: "RelayRecv", actions: ["transferReceive"] },
    ],
  };
  const view = report(parsePolicy(blocked), assembled());
  assert.equal(view.result.decisions.find(d => d.team === "RelaySend" && d.kind === "transfer")?.reason, "team_action");
  assert.equal(view.result.active.find(i => i.id === "Big1")?.location.kind, "tent");
  assert.equal(view.result.active.find(i => i.id === "Big1")?.location.id, "TentOld");
});

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function cliRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "relay-transfer-cli-"));
}

function cli(args: string[], expectedCode = 0) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 20_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  return JSON.parse(expectedCode === 2 ? result.stderr : result.stdout) as unknown;
}

test("CLI relay/transfer board, trace, width compare and signed issue work with two-side records", async () => {
  const root = await cliRoot();
  try {
    const policyPath = join(root, "policy.json");
    await writeFile(policyPath, JSON.stringify(transferPolicy));
    const tapes = scenarioTapes();
    const archives = Object.entries(tapes).map(([label, tape]) => {
      const path = join(root, label + ".bin");
      return { label, path, tape };
    });
    for (const file of archives) await writeFile(file.path, file.tape);
    const archiveArgs = archives.flatMap(f => ["--archive", f.label + "=" + f.path]);

    const board = cli(["relay", "--policy", policyPath, ...archiveArgs, "--at", "60", "--width", "1"]) as {
      claimable: { tent: string; boxes: string[] }[];
      lanes: { lane: string; waiting: string[] }[];
      sites: { kind: string; id: string; free: number; used: number; limit: number }[];
    };
    assert.deepEqual(board.claimable.map(g => [g.tent, g.boxes]),
      [["TentNew", ["Big1", "Big2"]], ["TentOld", ["Stay1"]]]);
    assert.deepEqual(board.lanes[0]?.waiting, []);
    const newSite = board.sites.find(s => s.id === "TentNew")!;
    assert.deepEqual([newSite.used, newSite.limit, newSite.free], [2, 2, 0]);

    const aliasBoard = cli(["transfer", "--policy", policyPath, ...archiveArgs, "--at", "60"]) as typeof board;
    assert.deepEqual(aliasBoard.claimable, board.claimable);
    const boardAlias = cli(["board", "--policy", policyPath, ...archiveArgs, "--at", "60"]) as typeof board;
    assert.deepEqual(boardAlias.claimable, board.claimable);
    const handoff = cli(["handoff", "--policy", policyPath, ...archiveArgs, "--lane", "Lane1", "--at", "40"]) as {
      lanes: unknown[]; sites: unknown[];
    };
    assert.equal(handoff.lanes.length, 1);
    assert.equal(handoff.sites.length, 3);

    const traced = cli(["trace", "--policy", policyPath, ...archiveArgs, "--box", "Big2"]) as {
      entries: { event: { kind: string; accepted: boolean; reason: string }; raw: string }[];
    };
    assert.equal(traced.entries.length, 6);
    assert.deepEqual(traced.entries.map(e => [e.event.kind, e.event.accepted, e.event.reason]), [
      ["receive", true, "receive"],
      ["load", true, "load"],
      ["unload", true, "unload"],
      ["transfer", true, "transfer"],
      ["transferReceive", false, "capacity"],
      ["transferReceive", true, "transferReceive"],
    ]);
    assert.ok(traced.entries.every(e => e.raw.startsWith("42443031") && e.raw.endsWith("0d0a")));
    const trackedStay = cli(["track", "--policy", policyPath, ...archiveArgs, "--box", "Stay1"]) as {
      entries: { event: { kind: string } }[];
    };
    assert.deepEqual(trackedStay.entries.map(e => e.event.kind), ["receive", "load", "unload"]);

    const compared = cli(["compare", "--policy", policyPath, ...archiveArgs, "--widths", "1,2,37,65536"]) as {
      same: boolean;
    };
    assert.equal(compared.same, true);

    const signedPath = join(root, "signed.json");
    const issued = cli(["issue", "--policy", policyPath, ...archiveArgs, "--out", signedPath]) as { count: number };
    assert.equal(issued.count, 4);
    const checked = cli(["verify", "--policy", policyPath, ...archiveArgs, "--signed", signedPath]) as {
      valid: boolean; differences: string[];
    };
    assert.equal(checked.valid, true);

    const outPath = join(root, "board.json");
    const written = cli(["relay", "--policy", policyPath, ...archiveArgs, "--at", "60", "--out", outPath]) as {
      ready: boolean; lanes: number;
    };
    assert.equal(written.ready, true);
    assert.equal(written.lanes, 1);
    const { readFile } = await import("node:fs/promises");
    const savedBoard = JSON.parse(await readFile(outPath, "utf8")) as typeof board;
    assert.deepEqual(savedBoard.claimable, board.claimable);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
