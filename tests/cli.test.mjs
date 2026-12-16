import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "cava-cli-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function run(...args) {
		const r = spawnSync(process.execPath, ["dist/cli.js", ...args, "-n", "--pitroot", root], {
			encoding: "utf8",
			input: "{Id:'Max',Address:{Zip:'8001'},Team:'Blue'}",
		});
		assert.equal(r.status, 0, r.stderr);
		assert.doesNotMatch(r.stdout, /\x1b|CLI \(v/);
		return args.includes("--json") ? JSON.parse(r.stdout) : r.stdout;
	}
	return { root, run, dir: join(root, "Driver") };
}
test("Cava routes -e by command, supports aliases and preserves sparse data", (t) => {
	const { run, root, dir } = fixture(t);
	run("add", "Driver", "-s", "-", "-w");
	assert.match(run("ls", "-l"), /Driver/);
	const before = readdirSync(dir);
	assert.match(before.join(), /cava-\d+.flag/);
	assert.equal(run("grep", "^80", "Driver", "-e", "-p", "Address.Zip", "--json")[0]._pit, "Driver");
	assert.equal(run("grep", "blue", "Driver", "-i", "--json").length, 1);
	run("Driver", "-e", join(root, "output"));
	assert.equal(JSON.parse(readFileSync(join(root, "output", "Driver.json")))[0].Id, "Max");
	assert.deepEqual(readdirSync(dir), before);
	run("del-prop", "Driver", "Max", "Address.Zip");
	const item = run("get", "Driver", "Max", "--json");
	assert.equal(item.Team, "Blue");
	assert.equal(item.Address?.Zip ?? null, null);
	run("del", "Driver", "Max");
	assert.deepEqual(run("get", "Driver", "--json"), []);
	assert.equal(run("get", "Driver", "--with-deleted", "--json")[0].Deleted, true);
});
test("audit and archive retain evidence, prune only expired PID matches", (t) => {
	const { dir, run } = fixture(t);
	run("seed", "Driver", "--source", "-");
	const events = join(dir, "Events");
	mkdirSync(events);
	const row = { EventId: "1", Machine: "test", UtcTime: "2020-01-01T00:00:00Z", Level: "Warning" };
	writeFileSync(join(events, "a.event"), JSON.stringify(row));
	for (const pid of [21, 22]) {
		writeFileSync(join(dir, "host-test-" + pid + ".flag"), "host:test:21|2020-01-01T00:00:00Z");
	}
	const preview = run("maintain", "Driver", "--archive-events", "--json");
	assert.equal(preview.EventFilesEligible, 1);
	assert.deepEqual(readdirSync(events), ["a.event"]);
	const report = run(
		"maintain",
		"Driver",
		"--archive-events",
		"--apply",
		"--prune-process-flags",
		"--older-than",
		"01:00:00",
		"--json",
	);
	assert.equal(report.EventFilesArchived, 1);
	assert.equal(report.ProcessFlagsPruned, 1);
	assert.ok(existsSync(join(dir, "host-test-22.flag")));
	assert.ok(existsSync(join(dir, "Master.flag")));
	assert.deepEqual(readdirSync(events), ["Events_20200101-0000_to_20200101-0000.zip"]);
	assert.deepEqual(run("audit", "Driver", "--machine", "test", "--level", "warning", "--json"), [row]);
	assert.deepEqual(run("audit", "Driver", "--level", "error", "--json"), []);
});
test("WWWA maintenance does not invent missing members and strict seed checks every target", (t) => {
	const { run, root } = fixture(t);
	run("seed", "Person", "-s", "-");
	const reports = run("maintain", "--wwwa", "--apply", "--json");
	assert.equal(reports.filter((r) => r.Deferred.some((x) => x.includes("not created"))).length, 3);
	assert.deepEqual(readdirSync(root), ["Person"]);
	const failure = spawnSync(process.execPath, [
		"dist/cli.js",
		"seed",
		"Person",
		"--patch",
		"-r",
		root,
		"-s",
		"-",
	], { input: '[{"Id":"Max","Team":"Red"},{"Id":"Missing"}]' });
	assert.equal(failure.status, 1);
	assert.equal(run("get", "Person", "Max", "--select", "Team", "--json"), "Blue");
	for (const name of ["Person", "Object", "Place", "Activity"]) {
		writeFileSync(join(root, name + ".json5"), JSON.stringify({ Id: name + "1" }));
	}
	run("seed", "--wwwa", "--source", root);
	assert.deepEqual(Object.keys(run("get", "--wwwa", "--json")).sort(), [
		"Activity",
		"Object",
		"Person",
		"Place",
	]);
});
test("A corrupt archive blocks retirement of loose events", (t) => {
	const { run, dir, root } = fixture(t);
	run("seed", "Driver", "-s", "-");
	const events = join(dir, "Events");
	mkdirSync(events);
	const event = join(events, "still-here.event");
	writeFileSync(event, '{"UtcTime":"2020-01-01T00:00:00Z","EventId":"one"}');
	writeFileSync(join(events, "Events_broken.zip"), "corrupt");
	const r = spawnSync(process.execPath, [
		"dist/cli.js",
		"maintain",
		"Driver",
		"--archive-events",
		"--apply",
		"-r",
		root,
		"--json",
	], { encoding: "utf8" });
	assert.equal(r.status, 1);
	assert.equal(JSON.parse(r.stdout).Succeeded, false);
	assert.ok(existsSync(event));
});
test("Repeat and mixed seed batches count source entries and preserve history", (t) => {
	const { run, root } = fixture(t);
	const file = join(root, "input.json");
	writeFileSync(
		file,
		JSON.stringify([{ Id: "A", Name: "Max" }, { Id: "A", Name: "Max" }, { Id: "B", Name: "Bob" }]),
	);
	assert.match(run("seed", "Driver", "-s", file), /2 written, 1 unchanged/);
	assert.match(run("add", "Driver", "-s", file, "--patch"), /0 written, 3 unchanged/);
	writeFileSync(file, JSON.stringify([{ Id: "A", Name: "Alex" }, { Id: "B", Name: "Bob" }]));
	assert.match(run("seed", "Driver", "-s", file, "-x"), /1 written, 1 unchanged/);
	assert.equal(run("history", "Driver", "A", "--json").length, 2);
	assert.equal(run("history", "Driver", "B", "--json").length, 1);
});
test("Local CLI distinguishes repeat, missing target and empty match", (t) => {
	const { root, run } = fixture(t);
	const file = join(root, "drivers.json");
	writeFileSync(file, '[{"Id":"A","Name":"Max"}]');
	assert.match(run("seed", "Driver", "-s", file), /1 written, 0 unchanged/);
	assert.match(run("seed", "Driver", "-s", file), /0 written, 1 unchanged/);
	assert.equal(JSON.parse(run("get", "Driver", "A", "--select", "Name")), "Max");
	assert.match(run("list", "-al"), /local directory[\s\S]*Driver.*KB/);
	assert.deepEqual(run("grep", "absent", "Driver", "--json"), []);
	for (
		const args of [["grep", "Max", "Missing", "--json"], ["list", "--json"], [
			"get",
			"Driver",
			"A",
			"--where",
			"Name == 'Max'",
		]]
	) {
		const r = spawnSync(process.execPath, ["dist/cli.js", ...args, "-n", "-r", root]);
		assert.equal(r.status, 1);
	}
	assert.equal(run("history", "Driver", "A", "--json").length, 1);
	assert.match(run("del", "Driver", "A"), /Deleted item 'A'/);
	assert.deepEqual(run("get", "Driver", "--json"), []);
});

test("Strict quartet aliases fail before a writer opens", (t) => {
	const { root } = fixture(t);
	for (const option of ["-x", "--id-exists", "--patch", "--require-exist", "--require-existing"]) {
		const result = spawnSync(process.execPath, [
			"dist/cli.js", "add", "--wwwa", "-s", root, option, "-r", root, "-n",
		], { encoding: "utf8" });
		assert.equal(result.status, 1);
		assert.match(result.stderr, /--patch/);
		assert.deepEqual(readdirSync(root), []);
	}
});
