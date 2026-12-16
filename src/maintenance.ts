import * as fs from "node:fs";
import { hostname } from "node:os";
import { RaiFile, RaiPath } from "@raikeep/lastro";
import { unzipSync, zipSync } from "fflate";
import { decode, Document, encode, hash, iso, object, ordinal, Pit, PitTiming, ticks } from "./index.js";

function files(dir: RaiPath) {
	if (!fs.existsSync(dir.fullPath)) return [];
	if (fs.lstatSync(dir.fullPath).isSymbolicLink()) throw Error("Refusing linked maintenance directory");
	return fs.readdirSync(dir.fullPath, { withFileTypes: true }).filter((e) => e.isFile()).map((e) =>
		new RaiFile(dir, e.name)
	).sort((a, b) => ordinal(a.filename, b.filename));
}
const read = (file: RaiFile) => fs.readFileSync(file.fullName);
function retire(file: RaiFile, original: Buffer) {
	if (!fs.lstatSync(file.fullName).isFile() || !read(file).equals(original)) {
		throw Error("File changed: " + file.filename);
	}
	fs.unlinkSync(file.fullName);
}
function unpack(bytes: Buffer) {
	let remaining = 128 * 1024 * 1024;
	const seen = new Set<string>();
	return unzipSync(bytes, {
		filter: (entry) => {
			if (
				!/^[^/\\]+\.(event|json)$/.test(entry.name) || seen.has(entry.name) ||
				(remaining -= entry.originalSize) < 0
			) throw Error("Invalid or oversized archive");
			seen.add(entry.name);
			return true;
		},
	});
}
function timestamp(row: Document) {
	return row.UtcTicks != null ? iso(BigInt(row.UtcTicks)) : iso(ticks(row.UtcTime));
}
const legacy = /_([a-f0-9]{64})(?:-[^.]*)?(?:\.event)?$/;
function events(dir: RaiPath) {
	const folder = dir.join("Events"),
		loose = new Map<string, Buffer>(),
		archived = new Map<string, Buffer>(),
		rows = new Map<string, Document>(),
		issues: string[] = [];
	let archives = 0;
	function accept(name: string, bytes: Buffer, store: Map<string, Buffer>) {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes), digest = legacy.exec(name)?.[1];
		const row = decode(text);
		if (!object(row) || digest && hash(text) !== digest) throw Error("Invalid event " + name);
		if (rows.has(name) && encode(rows.get(name)) !== encode(row)) throw Error("Conflicting event " + name);
		rows.set(name, row);
		store.set(name, bytes);
	}
	for (const file of files(folder)) {
		try {
			if (file.filename.endsWith(".event")) accept(file.filename, read(file), loose);
			else if (/^Events_.*\.zip$/.test(file.filename)) {
				archives++;
				for (const [name, bytes] of Object.entries(unpack(read(file)))) {
					if (name.endsWith(".event")) accept(name, Buffer.from(bytes), archived);
				}
			}
		} catch (e) {
			issues.push(file.filename + " " + e);
		}
	}
	return { folder, rows, issues, loose, archived, archives };
}
export function audit(dirs: RaiPath[], machine = "all", level = "Trace", json = false) {
	const levels = ["trace", "debug", "information", "warning", "error", "critical", "none"];
	const threshold = levels.indexOf(level.toLowerCase());
	if (threshold < 0) throw Error("Invalid severity");
	const host = machine.toLowerCase() === "local" ? hostname().toLowerCase() : machine.toLowerCase();
	const output: Document[] = [];
	for (const dir of dirs) {
		const { rows, issues } = events(dir);
		const seen = new Map<string, string>();
		for (const row of rows.values()) {
			const id = String(row.EventId ?? "").toLowerCase();
			if (id && seen.has(id)) {
				if (seen.get(id) !== encode(row)) issues.push("Conflicting EventId " + id);
				continue;
			}
			if (id) seen.set(id, encode(row));
			if (host !== "all" && String(row.Machine).toLowerCase() !== host) continue;
			if (Math.max(0, levels.indexOf(String(row.Level).toLowerCase())) >= threshold) output.push(row);
		}
		for (const issue of issues) {
			console.error("Audit warning: " + issue);
			process.exitCode = 1;
		}
	}
	const time = (r: Document) => {
		try {
			return timestamp(r);
		} catch {
			return "";
		}
	};
	output.sort((a, b) =>
		ordinal(a.Machine ?? "", b.Machine ?? "") || ordinal(time(a), time(b)) ||
		ordinal(a.EventId ?? "", b.EventId ?? "")
	);
	if (json) return output;
	if (!output.length) console.log("No matching events.");
	for (const r of output) console.log([time(r), r.Machine, r.Level, r.Stage, r.Message].join(" "));
}
function archive(dir: RaiPath, apply: boolean, r: Document) {
	const { folder, loose, archived, rows, issues, archives } = events(dir);
	r.EventArchivesObserved = archives;
	r.EventFilesObserved = loose.size;
	r.EventFilesValid = loose.size;
	r.Failures.push(...issues);
	if (issues.length) return;
	const entries: Record<string, Buffer> = Object.create(null), times: string[] = [];
	for (const [name, bytes] of loose) {
		if (archived.get(name)?.equals(bytes)) {
			r.EventFilesAlreadyArchived++;
			if (apply) {
				retire(new RaiFile(folder, name), bytes);
				r.EventFilesRemoved++;
			}
			continue;
		}
		try {
			times.push(timestamp(rows.get(name)!));
			entries[name] = bytes;
		} catch {
			r.Deferred.push("Invalid timestamp " + name);
		}
	}
	r.EventFilesEligible = times.length;
	if (!times.length) return;
	times.sort();
	const start = r.EventArchiveStartUtc = times[0], end = r.EventArchiveEndUtc = times.at(-1)!;
	const stamp = (s: string) => s.slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
	const file = new RaiFile(
		folder,
		r.EventArchiveName = "Events_" + stamp(start) + "_to_" + stamp(end) + ".zip",
	);
	if (!apply) return;
	file.writeNewDurable(
		zipSync({
			...entries,
			"Events.metadata.json": Buffer.from(
				encode({ EventCount: times.length, StartUtc: start, EndUtc: end, TimeBasis: "UTC" }),
			),
		}),
	);
	const verified = unpack(read(file));
	for (const [key, bytes] of Object.entries(entries)) {
		if (!verified[key] || !bytes.equals(verified[key])) throw Error("Archive verification failed");
	}
	r.EventArchivesCreated++;
	r.EventFilesArchived = times.length;
	for (const [name, bytes] of Object.entries(entries)) {
		retire(new RaiFile(folder, name), bytes);
		r.EventFilesRemoved++;
	}
}
function duration(input: string) {
	const m = /^(?:(\d+)\.)?(\d+):([0-5]\d):([0-5]\d)$/.exec(input);
	if (!m) throw Error("Expected [days.]hh:mm:ss");
	const ms = (((Number(m[1] || 0) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000;
	if (!Number.isFinite(ms) || ms <= 0) throw Error("Expected a positive duration");
	return ms;
}
export async function maintenance(pit: Pit, has: (key: string) => boolean, older?: string) {
	const apply = has("apply"), repair = has("repair-legacy-extensions"), prune = has("prune-process-flags");
	if (prune !== !!older || !apply && (prune || repair)) {
		throw Error("Pruning requires --older-than and --apply. Repair requires --apply.");
	}
	const limit = older ? duration(older) : Infinity;
	const dir = pit.directory, changes = pit.file.changes(), before = files(dir);
	const r: Document = {
		PitFile: pit.file.fullName,
		Applied: apply,
		CurrentMaster: false,
		CanonicalPersisted: false,
		Deferred: [],
		Failures: [],
		EventArchiveName: "",
		EventArchiveStartUtc: null,
		EventArchiveEndUtc: null,
	};
	for (
		const key
			of "ChangeFilesObserved ChangeFilesValid ChangeFilesMerged ChangeFilesInvalid ChangeFilesEligible ChangeFilesRemoved ReceiptsObserved ReceiptsCreated ReceiptsRetained ReceiptsMalformed ReceiptsOrphaned ReceiptsRemoved ProcessFlagsActive ProcessFlagsExpired ProcessFlagsReleased ProcessFlagsNaturallyExpired ProcessFlagsMalformed ProcessFlagsPruned MasterFlagsObserved ConflictFlagsObserved LegacyArtifactsObserved LegacyArtifactsRepaired EventFilesObserved EventFilesValid EventFilesInvalid EventFilesEligible EventFilesAlreadyArchived EventFilesArchived EventFilesRemoved EventArchivesObserved EventArchivesCreated EventArchivesReused"
				.split(" ")
	) r[key] = 0;
	if (!fs.existsSync(pit.file.fullName)) {
		r.Deferred.push("Pit does not exist and was not created: " + pit.file.fullName);
		r.Succeeded = true;
		return r;
	}
	r.ChangeFilesObserved = r.ChangeFilesValid = changes.length;
	const receipts = before.filter((f) => f.filename.endsWith(".receipt"));
	r.ReceiptsObserved = receipts.length;
	const pending = new Set(changes.map((c) => c.name.replace(/\.json$/, ".receipt")));
	for (const file of receipts) {
		const orphan = !pending.has(file.filename);
		if (orphan) r.ReceiptsOrphaned++;
		try {
			const stamp = ticks(read(file).toString().trim());
			if (!orphan && ticks(new Date().toISOString()) - stamp >= 6000000000n) r.ChangeFilesEligible++;
		} catch {
			r.ReceiptsMalformed++;
			r.Deferred.push("Invalid receipt " + file.filename);
		}
	}
	const outcome = await pit.maintain(apply);
	r.CurrentMaster = r.CanonicalPersisted = "outcome" in outcome && outcome.outcome === "Wrote";
	r.ChangeFilesMerged = apply ? changes.length : 0;
	if (apply && !r.CurrentMaster) r.Deferred.push("Canonical cleanup requires current master authority.");
	r.ChangeFilesRemoved = changes.filter((f) => !fs.existsSync(new RaiFile(dir, f.name).fullName)).length;
	r.ReceiptsRetained = receipts.filter((f) => fs.existsSync(f.fullName)).length;
	r.ReceiptsRemoved = receipts.length - r.ReceiptsRetained;
	r.ReceiptsCreated = files(dir).filter((f) => f.filename.endsWith(".receipt")).length - r.ReceiptsRetained;
	r.ReceiptsRetained += r.ReceiptsCreated;
	const ttl = (await PitTiming.load(dir)).ticket * 1000;
	function migrate(file: RaiFile, name: string, bytes: Buffer) {
		const target = new RaiFile(file.directory, name);
		if (!fs.existsSync(target.fullName)) target.writeNewDurable(bytes);
		if (!fs.lstatSync(target.fullName).isFile() || !read(target).equals(bytes)) {
			throw Error("Conflicting destination " + name);
		}
		retire(file, bytes);
		r.LegacyArtifactsRepaired++;
	}
	for (const file of before) {
		const n = file.filename, flag = n.endsWith(".flag");
		if (/^Master.*\.flag$/.test(n)) {
			r[n === "Master.flag" ? "MasterFlagsObserved" : "ConflictFlagsObserved"]++;
			continue;
		}
		if (!flag && !/^[^./]+-\d+$/.test(n)) continue;
		const bytes = read(file),
			parts = /^([^|\r\n]+)\|([^|\r\n]+)$/.exec(bytes.toString().trim()),
			pid = /^.+-.+-(\d+)(?:\.flag)?$/.exec(n)?.[1];
		if (!parts || !Number.isFinite(Date.parse(parts[2]))) {
			if (flag) r.ProcessFlagsMalformed++;
			continue;
		}
		const time = Date.parse(parts[2]),
			age = Date.now() - time,
			identity = !!pid && parts[1].endsWith(":" + pid) && !n.startsWith("Master") &&
				parts[1].replaceAll(":", "-") === n.replace(/\.flag$/, "");
		try {
			ticks(parts[2]);
		} catch {
			if (flag) r.ProcessFlagsMalformed++;
			continue;
		}
		if (!flag) {
			if (identity) {
				r.LegacyArtifactsObserved++;
				if (repair) migrate(file, n + ".flag", bytes);
			}
			continue;
		}
		if (age <= ttl) {
			r.ProcessFlagsActive++;
			continue;
		}
		r.ProcessFlagsExpired++;
		r[time === 0 ? "ProcessFlagsReleased" : "ProcessFlagsNaturallyExpired"]++;
		if (prune && identity && age >= limit) {
			retire(file, bytes);
			r.ProcessFlagsPruned++;
		}
	}
	for (const file of files(dir.join("Events"))) {
		const match = legacy.exec(file.filename);
		if (!match) continue;
		const bytes = read(file);
		if (hash(bytes.toString()) !== match[1]) continue;
		const row = decode(bytes.toString());
		if (!object(row) || row.SchemaVersion !== "1" || !row.EventId || !row.UtcTime) continue;
		r.LegacyArtifactsObserved++;
		if (apply) migrate(file, file.filename.slice(0, match.index) + ".event", bytes);
	}
	if (has("archive-events")) archive(dir, apply, r);
	r.Succeeded = !r.Failures.length;
	if (!r.Succeeded) process.exitCode = 1;
	return r;
}
