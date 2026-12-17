import { test } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Os, RaiFile, RaiPath } from "@raikeep/lastro";
import { cloudClaimFile, releaseClaim, Ticket } from "../dist/storage.js";
import { hash } from "../dist/protocol.js";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "cava-claim-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return new RaiPath(root).join("Person").mkdir();
}

function fail(code) {
	throw Object.assign(new Error(code), { code });
}

test("Cloud claim key uses the physical pit directory and stays under local TempDir", async (t) => {
	const pit = fixture(t);
	const alias = join(pit.fullPath, "..", "alias");
	symlinkSync(pit.fullPath, alias, "junction");
	const gate = cloudClaimFile(pit);
	const canonical = realpathSync(pit.fullPath);
	assert.equal(gate.directory.fullPath, Os.TempDir.join("raikeep-cava-claims").fullPath);
	assert.equal(Os.cloudFor(gate.directory), undefined);
	assert.equal(
		gate.filename,
		hash(process.platform === "win32" ? canonical.toLowerCase() : canonical) + ".cava-claim",
	);
	assert.notEqual(cloudClaimFile(fixture(t)).fullName, gate.fullName);
	const other = cloudClaimFile(new RaiPath(alias));
	assert.equal(other.fullName, gate.fullName);
	gate.writeNewDurable("first");
	try {
		assert.equal(existsSync(join(pit.fullPath, ".cava-claim")), false);
		assert.throws(() => other.writeNewDurable("second"), { code: "EEXIST" });
	} finally {
		await releaseClaim(gate, "first");
	}
	assert.equal(existsSync(gate.fullName), false);
});

test("Transient DrvFs unlink failures recover and the next claimant can enter", async (t) => {
	const gate = new RaiFile(fixture(t), ".cava-claim");
	gate.writeNewDurable("first");
	const errors = ["EACCES", "EBUSY", "EPERM"];
	let attempts = 0;
	await releaseClaim(gate, "first", (file) => {
		attempts++;
		if (errors.length) fail(errors.shift());
		unlinkSync(file);
	});
	assert.equal(attempts, 4);
	gate.writeNewDurable("next");
	await releaseClaim(gate, "next");
	await releaseClaim(gate, "next");
});

test("Cleanup stops on a replacement token and surfaces persistent or unrelated errors", async (t) => {
	const gate = new RaiFile(fixture(t), ".cava-claim");
	gate.writeNewDurable("original");
	let attempts = 0;
	await releaseClaim(gate, "original", (file) => {
		attempts++;
		writeFileSync(file, "replacement");
		fail("EACCES");
	});
	assert.equal(attempts, 1);
	for (const [code, limit] of [["EACCES", 5], ["EIO", 1]]) {
		attempts = 0;
		await assert.rejects(
			releaseClaim(gate, "replacement", () => {
				attempts++;
				fail(code);
			}),
			{ code },
		);
		assert.equal(attempts, limit);
		assert.equal(readFileSync(gate.fullName, "utf8"), "replacement");
	}
});

test("A non-cloud Python claim still prevents simultaneous Cava ticket replacement", async (t) => {
	const pit = fixture(t);
	const gate = new RaiFile(pit, ".cava-claim");
	gate.writeNewDurable("python");
	assert.equal(await new Ticket(pit).acquire(undefined), false);
	assert.equal(readFileSync(gate.fullName, "utf8"), "python");
	assert.equal(existsSync(join(pit.fullPath, "Master.flag")), false);
});
