import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RaiPath } from "@raikeep/lastro";
import { batches, decode, hash, now, Pit, PitItem, revisionId } from "../dist/index.js";
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "cr102-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return new RaiPath(root).join("Driver").mkdir();
}
test("CR101 C# binary64, offsets and 100ns", () => {
	for (const v of decode(readFileSync(new URL("./identity.json", import.meta.url), "utf8"))) {
		assert.equal(revisionId(v.Fragment), v.RevisionId);
	}
});
test("live sparse edit, historical query and zero flag reads", async (t) => {
	const dir = fixture(t), pit = new Pit(dir, { unflagged: true });
	const item = new PitItem({ Id: "A", Who: { Owner: "Max", City: "Z" }, Steps: [1, 2] });
	pit.add(item);
	assert.equal(item, pit.get("A"));
	const first = item.Modified;
	item.Who.Owner = "Adele";
	item.extendWith({ Steps: [3] });
	item.deletePropertyPath("Who.City");
	await pit.save();
	const reader = new Pit(dir, { readOnly: true });
	assert.equal(reader.query("A", { at: first, select: "Who.Owner" }), "Max");
	assert.deepEqual(
		reader.query(undefined, { where: "Who.Owner == 'Adele' && Who.City == null", select: "Steps" }),
		[[3]],
	);
	assert.deepEqual(readdirSync(dir.fullPath), ["Driver.pit"]);
	assert.throws(() => reader.add({ Id: "B" }));
});
test("foreign ticket, replays, immutable batches and 10 minute grace", async (t) => {
	const dir = fixture(t), pit = new Pit(dir);
	const path = (name) => join(dir.fullPath, name);
	writeFileSync(path("Master.flag"), "Held|Peer-app-123|" + now() + "||");
	for (let i = 0; i < 1200; i++) pit.add({ Id: "id" + i });
	assert.equal((await pit.save()).outcome, "PublishedAsChanges");
	assert.equal(readdirSync(dir.fullPath).filter((n) => n.endsWith(".json")).length, 5);
	const reader = new Pit(dir, { readOnly: true });
	assert.equal(reader.query().length, 1200);
	writeFileSync(path("Master.flag"), "Returned|Peer-app-123|" + now() + "|" + now() + "|Peer");
	assert.equal((await pit.maintain(true)).outcome, "Wrote");
	const receipts = readdirSync(dir.fullPath).filter((n) => n.endsWith(".receipt"));
	assert.equal(receipts.length, 5);
	for (const f of receipts) writeFileSync(path(f), "2000-01-01T00:00:00.0000000Z");
	const next = new Pit(dir, { unflagged: true });
	assert.equal((await next.maintain(true)).pending, 0);
	assert.equal(new Pit(dir, { readOnly: true }).query().length, 1200);
});
test("flat and nested revisions yield the same history", (t) => {
	const dir = fixture(t);
	const rows = ["A", "B", "A"].map((Id, i) => ({ Id, Modified: now(), Deleted: false, i }));
	for (const group of [rows, rows.map((r) => [r])]) {
		const text = JSON.stringify(group);
		writeFileSync(join(dir.fullPath, "639328443450844631_X-cava-1_" + hash(text) + ".json"), text);
	}
	const p = new Pit(dir, { readOnly: true });
	assert.equal(p.history("A").length, 2);
	assert.equal(p.getWithout("A", [revisionId(rows[2])]).i, 0);
	assert.equal([...batches(rows)].length, 1);
});
test("a competing master copy prevents canonical replacement", async (t) => {
	const dir = fixture(t);
	const conflict = join(dir.fullPath, "Master (1).flag");
	writeFileSync(conflict, "unresolved");
	const pit = new Pit(dir);
	pit.add({ Id: "A", Lap: 2 });
	assert.equal((await pit.save()).outcome, "PublishedAsChanges");
	assert.equal(readFileSync(conflict, "utf8"), "unresolved");
	assert.equal(readdirSync(dir.fullPath).some((f) => f.endsWith(".pit")), false);
	assert.equal(new Pit(dir, { readOnly: true }).get("A").Lap, 2);
});
test("missing canonical does not silently reset a live session", async (t) => {
	const dir = fixture(t);
	const pit = new Pit(dir, { unflagged: true });
	pit.add({ Id: "A", Lap: 1 });
	await pit.save();
	rmSync(join(dir.fullPath, "Driver.pit"));
	pit.add({ Id: "B", Lap: 2 });
	await assert.rejects(pit.save(), /disappeared/);
	assert.deepEqual(readdirSync(dir.fullPath), []);
});
test("read-only objects are detached from history", async (t) => {
	const dir = fixture(t);
	const writer = new Pit(dir, { unflagged: true });
	writer.add({ Id: "A", Team: { Name: "RAI" } });
	await writer.save();
	const reader = new Pit(dir, { readOnly: true });
	reader.get("A").Team.Name = "changed";
	assert.equal(reader.get("A").Team.Name, "RAI");
	assert.equal(reader.history("A", { revisions: true }).Revisions.length, 1);
	assert.equal(reader.history("A", { revisions: false }).length, 1);
	reader.dispose();
});

const contract = JSON.parse(readFileSync(new URL("./cr124.json", import.meta.url), "utf8"));
for (const initial of contract.school) {
	test("CR124 School " + (initial.School ? "update" : "introduction"), async (t) => {
		const dir = fixture(t), pit = new Pit(dir, { unflagged: true });
		pit.add({ Id: "S", ...initial });
		pit.add({ Id: "Other", ...contract.school[1] });
		pit.get("Other").deleteProperty("SchoolName");
		assert.equal(pit.get("Other").School, "CMS");
		assert.equal(pit.get("Other").SchoolName, undefined);
		assert.equal(pit.history("Other")[1].SchoolName, "Correia Middle School");
		await pit.save();
		const item = pit.get("S"), before = pit.history("S");
		assert.throws(() => item.extendWith(contract.invalid), /SchoolName/);
		assert.deepEqual(pit.history("S"), before);
		assert.equal((await pit.save()).outcome, "NothingToWrite");
		assert.equal(new Pit(dir, { readOnly: true }).get("S").School, initial.School);
		item.extendWith(contract.valid);
		assert.equal(item.School, "PLHS");
		assert.equal(item.SchoolName, initial.SchoolName);
		item.extendWith(contract.pair);
		assert.equal(item.SchoolName, contract.pair.SchoolName);
		item.deleteProperty("SchoolName");
		assert.equal(item.SchoolName, undefined);
	});
}
test("CR124 Vasco, raw removal, G05, G07 and literal dots", async (t) => {
	const pit = new Pit(fixture(t), { unflagged: true });
	pit.add({ Id: "S", ...contract.live, ...contract.vasco, "Who.A": "literal" });
	const item = pit.get("S"), before = pit.history("S");
	for (const patch of [contract.mixed, contract.nested, { F: null }]) {
		assert.throws(() => item.extendWith(patch), /null/);
		assert.throws(() => pit.add({ Id: "S", ...patch }), /null/);
	}
	const detached = new PitItem("S");
	detached.F = null;
	assert.throws(() => pit.add(detached), /null/);
	delete item.Who.A;
	assert.throws(() => pit.get("S"), /Who.A/);
	assert.deepEqual(item.Who.A, ["p1"]);
	item.F = null;
	assert.throws(() => pit.history("S"), /F/);
	assert.equal(item.F, "x");
	assert.deepEqual(pit.history("S"), before);
	item.Status = "Done";
	item.deletePropertyPath("Who.A");
	const [deletion, change, original] = pit.history("S");
	assert.deepEqual(deletion.Who, { A: null });
	assert.equal(deletion.Status, undefined);
	assert.equal(change.Status, "Done");
	assert.equal(original.Status, "Open");
	assert.equal(pit.getWithout("S", [revisionId(change)]).Status, "Open");
	assert.deepEqual(pit.getWithout("S", [revisionId(deletion)]).Who.A, ["p1"]);
	assert.equal(item["Who.A"], "literal");
	item.deleteProperty("Who.A");
	assert.equal(item["Who.A"], undefined);
	assert.deepEqual(item.Who.B, ["p2"]);
	item.extendWith(contract.values);
	assert.deepEqual(item.Data, contract.values.Data);
});
test("CR124 typed votes, assignment, deep merge and non-data values", async (t) => {
	class Vote { #accepted = "9"; toJSON() { return { Accepted: this.#accepted }; } }
	class Private { #x = 1; }
	class Open { value = 1; }
	const dir = fixture(t), pit = new Pit(dir, { unflagged: true });
	pit.add({ Id: "A", ...contract.votes });
	const item = pit.get("A");
	item.extendWith(contract.vote);
	await pit.save();
	assert.deepEqual(new Pit(dir, { readOnly: true }).get("A").Votes,
		{ p1: { Accepted: "7", Rejected: "1" }, p2: { Accepted: "5" } });
	const before = pit.history("A");
	for (const value of [new Map(), new Set(), new Private(), new Open(), undefined, { toJSON: () => null }]) {
		assert.throws(() => item.extendWith({ Votes: { p1: value } }), /Votes.p1/);
		assert.throws(() => pit.add({ Id: "A", Votes: { p1: value } }), /Votes.p1/);
		item.Votes.p1 = value;
		assert.throws(() => pit.get("A"), /Votes.p1/);
		assert.deepEqual(pit.history("A"), before);
		assert.equal(item.Votes.p1.Accepted, "7");
	}
	item.Votes.p1 = new Vote();
	item.Start = new Date("2026-12-30T18:00:00-08:00");
	await pit.save();
	const reopened = new Pit(dir, { readOnly: true }).get("A");
	assert.deepEqual(reopened.Votes, { p1: { Accepted: "9" }, p2: { Accepted: "5" } });
	assert.equal(reopened.Start, "2026-12-31T02:00:00.000Z");
});

test("CR127 detached and live Note omission and explicit clear", async (t) => {
	const dir = fixture(t), pit = new Pit(dir, { unflagged: true });
	pit.add({ Id: "B", Note: 0 });
	assert.equal(pit.get("B").Note, "0");
	pit.add({ Id: "A" });
	const item = pit.get("A");
	assert.equal(item.Note, "");
	item.Note = "old";
	const delta = new PitItem("A");
	assert.equal(delta.Note, "");
	delta.extendWith({ Votes: { "7011": 1 } });
	pit.add(delta);
	assert.equal(item.Note, "old");
	assert.equal(Object.hasOwn(pit.history("A")[0], "Note"), false);
	assert.throws(() => item.extendWith({ Note: null }));
	item.deletePropertyPath("Note");
	assert.equal(item.Note, "");
	item.Note = "again";
	const clear = new PitItem("A");
	clear.Note = "";
	pit.add(clear);
	await pit.save();
	const reader = new Pit(dir, { readOnly: true });
	assert.equal(reader.get("A").Note, "");
	assert.deepEqual(reader.history("A").slice(0, 3).map(r => r.Note), ["", "again", ""]);
});
