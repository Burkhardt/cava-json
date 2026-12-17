import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RaiPath } from "@raikeep/lastro";
import { Pit } from "../dist/index.js";
import { Ticket } from "../dist/storage.js";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "cava-ticket-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return new RaiPath(root).join("Person").mkdir();
}

test("A stale auxiliary claim has no authority and both replicated files keep their identity", async (t) => {
	const dir = fixture(t);
	const path = (name) => join(dir.fullPath, name);
	writeFileSync(path(".cava-claim"), "stale");
	writeFileSync(path("Master.flag"), "Returned|peer-1|2020-01-01T00:00:00Z|2020-01-01T00:00:01Z|peer");
	writeFileSync(path("Person.pit"), "[]");
	const identity = () =>
		["Master.flag", "Person.pit"].map((name) => statSync(path(name), { bigint: true }).ino);
	const original = identity();
	const pit = new Pit(dir);
	pit.add({ Id: "A" });
	assert.equal((await pit.save()).outcome, "Wrote");
	assert.deepEqual(identity(), original);
	assert.match(readFileSync(path("Master.flag"), "utf8"), /^Returned\|/);
	assert.equal(readFileSync(path(".cava-claim"), "utf8"), "stale");
	assert.deepEqual(readdirSync(dir.fullPath).sort(), [".cava-claim", "Master.flag", "Person.pit"]);
});

test("A competing ticket arriving after claim cannot be returned by the loser", async (t) => {
	const dir = fixture(t);
	const ticket = new Ticket(dir);
	assert.equal(await ticket.acquire(undefined), true);
	const master = join(dir.fullPath, "Master.flag");
	assert.match(readFileSync(master, "utf8"), /^Held\|/);
	const peer = "Held|peer-1|" + new Date().toISOString() + "||";
	writeFileSync(master, peer);
	assert.equal(ticket.owns(), false);
	ticket.release();
	assert.equal(readFileSync(master, "utf8"), peer);
	assert.deepEqual(readdirSync(dir.fullPath), ["Master.flag"]);
});

test("An incomplete ticket is never treated as a free turn", async (t) => {
	const dir = fixture(t);
	const master = join(dir.fullPath, "Master.flag");
	writeFileSync(master, "");
	assert.equal(await new Ticket(dir).acquire(undefined), false);
	assert.equal(readFileSync(master, "utf8"), "");
});
