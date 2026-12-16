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
	pit.add({ Id: "A", Steps: [3], Who: { City: null } });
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
