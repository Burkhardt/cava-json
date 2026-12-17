import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import JSON5 from "json5";
import { Os, RaiFile, RaiPath, TextFile } from "@raikeep/lastro";
import {
	batches,
	decode,
	format,
	hash,
	marker,
	now,
	PitCorruptError,
	revisionId,
	Row,
	rowOf,
	ticks,
} from "./protocol.js";

function read(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
	}
}
export class PitTiming {
	constructor(readonly ticket = 120, readonly pit = 60, readonly flag = 15, readonly buffer = 5) {
		if (
			[ticket, pit, flag, buffer].some((n) => !Number.isFinite(n) || n < 0 || n > 2147483) ||
			ticket <= pit + flag + buffer
		) throw new Error("Invalid timing.json5");
	}
	static async load(dir: RaiPath, cloud = Os.cloudFor(dir)) {
		const root = cloud?.root.fullPath ?? path.resolve(dir.fullPath, "../..");
		const file = path.join(root, "JsonPit", "timing.json5");
		let c;
		try {
			c = JSON5.parse(read(file) ?? "{}");
		} catch (e) {
			if (
				!cloud || cloud.provider !== Os.TestDataCloud ||
				!["EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")
			) throw e;
			const res = await fetch("http://127.0.0.1:4042/timing?cloud=" + encodeURIComponent(cloud.provider), {
				signal: AbortSignal.timeout(3000),
				redirect: "error",
			});
			if (!res.ok) throw e;
			const body = await res.json() as any;
			const row = body.clouds?.[0];
			if (
				body.raikeepConfigPath !== Os.ConfigFileFullName || body.clouds.length !== 1 || !row?.present ||
				row.cloud !== cloud.provider || !row.roles?.includes("TestDataCloud") || row.cloudRoot !== root ||
				row.timingPath !== file
			) throw e;
			c = {
				TicketDurationSeconds: row.ticketDurationSeconds,
				SyncPitDurationSeconds: row.syncPitDurationSeconds,
				SyncFlagDurationSeconds: row.syncFlagDurationSeconds,
				BufferSeconds: row.bufferSeconds,
			};
		}
		if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error("Invalid timing configuration");
		return new PitTiming(
			c.TicketDurationSeconds,
			c.SyncPitDurationSeconds,
			c.SyncFlagDurationSeconds,
			c.BufferSeconds,
		);
	}
}
const machine = hostname().split(".")[0];
export const owner = machine + "-cava-" + process.pid;
const bans = new Map<string, number>();
// Only the read/replace of Master.flag needs local serialization. Cloud
// clients must never see this host's temporary claim file.
export function cloudClaimFile(dir: RaiPath) {
	const folder = Os.TempDir.join("raikeep-cava-claims");
	if (Os.cloudFor(folder)) throw new Error("Cava requires a non-cloud TempDir for claims");
	const canonical = fs.realpathSync(dir.fullPath);
	const key = hash(process.platform === "win32" ? canonical.toLowerCase() : canonical);
	return new RaiFile(folder.mkdir(), key + ".cava-claim");
}

export async function releaseClaim(gate: RaiFile, token: string, unlink = fs.unlinkSync) {
	for (let attempt = 0;; attempt++) {
		try {
			// A delayed retry must never remove a successor's claim.
			if (attempt && read(gate.fullName) !== token) return;
			unlink(gate.fullName);
			return;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			if (attempt >= 4 || !["EACCES", "EBUSY", "EPERM"].includes(code ?? "")) throw e;
			await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
		}
	}
}

export class Ticket {
	private claim = "";
	private expires = 0;
	private window = 0;
	private master: TextFile;
	private processFlag: TextFile;
	constructor(private dir: RaiPath) {
		this.master = new TextFile(dir, "Master.flag");
		this.processFlag = new TextFile(dir, owner + ".flag");
	}
	private conflictingMaster() {
		return fs.readdirSync(this.dir.fullPath).some((name) =>
			/^Master.*\.flag$/i.test(name) && name !== "Master.flag"
		);
	}
	async acquire(cloud: ReturnType<typeof Os.cloudFor>) {
		if (this.conflictingMaster()) return false;
		const t = await PitTiming.load(this.dir, cloud);
		// Non-cloud pits retain the shared Python/Cava claim path.
		const gate = cloud ? cloudClaimFile(this.dir) : new RaiFile(this.dir, ".cava-claim");
		const token = owner + ":" + randomUUID();
		try {
			gate.writeNewDurable(token);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw e;
		}
		let ready = 0;
		try {
			const start = Date.now();
			this.window = (t.pit + t.buffer) * 1000;
			if (start < (bans.get(this.master.fullName) ?? 0)) return false;
			const old = read(this.master.fullName)?.trim();
			let written = "", host = "";
			if (old) {
				let fields = old.split("|");
				if (fields.length === 2) fields = ["Held", ...fields, "", ""];
				const [state, id, claimed, last, previous] = fields;
				if (fields.length !== 5 || !id || !Number.isFinite(Date.parse(claimed))) return false;
				if (state === "Held") {
					if (start < Date.parse(claimed) + 1000 * t.ticket) return false;
					ready = start + this.window;
				} else if (state === "Returned" && previous && Number.isFinite(Date.parse(last))) {
					if (
						(cloud ? previous.toLowerCase() === machine.toLowerCase() : id === owner) &&
						start < Date.parse(last) + this.window
					) return false;
					ready = Math.min(Date.parse(last), start) + this.window;
				} else return false;
				written = last;
				host = previous;
			}
			this.claim = now();
			this.expires = start + t.ticket * 1000;
			this.master.writeAllText(["Held", owner, this.claim, written, host].join("|"));
			this.processFlag.writeAllText(machine + ":cava:" + process.pid + "|" + this.claim);
			ready = Math.max(ready, start + (t.flag + t.buffer) * 1000);
		} finally {
			await releaseClaim(gate, token);
		}
		if (cloud) await new Promise((resolve) => setTimeout(resolve, Math.max(0, ready - Date.now())));
		return this.owns();
	}
	owns() {
		return this.matchesClaim() && !this.conflictingMaster();
	}
	private matchesClaim() {
		const fields = read(this.master.fullName)?.trim().split("|");
		return Date.now() < this.expires && fields?.[0] === "Held" && fields[1] === owner &&
			fields[2] === this.claim;
	}
	release(retainWindow = false) {
		if (!this.claim) return;
		if (this.matchesClaim()) {
			this.master.writeAllText(["Returned", owner, this.claim, now(), machine].join("|"));
			bans.set(this.master.fullName, Date.now() + this.window);
		}
		if (!retainWindow && read(this.processFlag.fullName)?.trim().endsWith("|" + this.claim)) {
			fs.unlinkSync(this.processFlag.fullName);
		}
		this.claim = "";
	}
}
export class PitFile extends RaiFile {
	snapshot() {
		const text = read(this.fullName);
		if (text === undefined) return { rows: [] as Row[], enabled: false, text };
		const root = decode(text);
		const enabled = root?.Format === format;
		const groups = enabled ? root.Histories : root;
		if (!Array.isArray(groups) || !groups.every(Array.isArray)) {
			throw new PitCorruptError("Unsupported pit format");
		}
		const rows: Row[] = groups.flat().map(rowOf);
		if (!enabled && rows.some((r) => r[marker])) throw new PitCorruptError("Decision outside JsonPit/4.8");
		return { rows, enabled, text };
	}
	changes() {
		const files: { name: string; text: string; rows: Row[] }[] = [];
		if (!fs.existsSync(this.directory.fullPath)) return files;
		for (const name of fs.readdirSync(this.directory.fullPath)) {
			const m = /^\d+_(.+?)(?:_([a-f0-9]{4}|[a-f0-9]{64}))?\.json$/i.exec(name);
			if (!m) continue;
			const text = read(new RaiFile(this.directory, name).fullName);
			if (!text) continue;
			if (m[2] && !hash(text).startsWith(m[2].toLowerCase())) {
				throw new PitCorruptError("Checksum mismatch " + name);
			}
			const raw = decode(text);
			if (!Array.isArray(raw) || !raw.length || raw.some((g) => Array.isArray(g) && !g.length)) {
				throw new PitCorruptError("Invalid ChangeFile");
			}
			files.push({ name, text, rows: raw.flat().map(rowOf) });
		}
		return files;
	}
	publish(rows: Row[]) {
		for (const { text, stamp } of batches(rows)) {
			const sha = hash(text);
			const change = new RaiFile(
				this.directory,
				stamp + "_" + owner + "_" + (rows.length === 1 ? sha.slice(0, 4) : sha) + ".json",
			);
			try {
				change.writeNewDurable(text);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			}
			if (read(change.fullName) !== text) throw new Error("ChangeFile collision");
		}
	}
	account(owns: () => boolean) {
		const snapshot = this.snapshot();
		const ids = new Set(snapshot.rows.map(revisionId));
		for (const change of this.changes()) {
			if (!owns() || !change.rows.every((r) => ids.has(revisionId(r)))) continue;
			const receipt = new TextFile(this.directory, change.name.replace(/\.json$/, ".receipt"));
			const stamp = read(receipt.fullName);
			if (stamp === undefined) {
				receipt.writeNewDurable(now());
				continue;
			}
			if (ticks(now()) - ticks(stamp.trim()) < 6000000000n) continue;
			const file = new RaiFile(this.directory, change.name);
			if (
				read(file.fullName) !== change.text || read(this.fullName) !== snapshot.text ||
				read(receipt.fullName) !== stamp || !owns()
			) continue;
			fs.unlinkSync(file.fullName);
			fs.unlinkSync(receipt.fullName);
		}
	}
}
