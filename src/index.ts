import { removeProperty } from "./mutation.js";
import { Os, RaiPath, segment, TextFile } from "@raikeep/lastro";
import { randomUUID } from "node:crypto";
import { owner, PitFile, Ticket } from "./storage.js";
import {
	businessData,
	plain,
	copy,
	Document,
	encode,
	format,
	JsonPitError,
	marker,
	now,
	object,
	ordinal,
	PitItem,
	PitItems,
	ProtectedAttributeError,
	rejectNullProperties,
	revisionId,
	Row,
	rowOf,
	ticks,
} from "./protocol.js";
import { predicate, projection } from "./query.js";
export * from "./protocol.js";
export { PitFile, PitTiming } from "./storage.js";
export * from "./query.js";
export class PitSaveResult {
	constructor(
		readonly outcome: "Wrote" | "NothingToWrite" | "PublishedAsChanges" | "PitNotLoaded",
		readonly fragmentCount = 0,
	) {}
}
export abstract class JsonPitBase {
	readonly file: PitFile;
	constructor(readonly directory: RaiPath, readonly readOnly: boolean, readonly unflagged: boolean) {
		this.file = new PitFile(directory, segment(directory.name) + ".pit");
	}
}
export interface Query {
	at?: string;
	withDeleted?: boolean;
	without?: string[];
	select?: string;
	where?: string;
}
const reserved = ["Id", "Modified", "Deleted", marker];
function delta(before: Document, after: Document): Document {
	const patch = Object.create(null);
	for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (!Object.hasOwn(after, k)) {
			patch[k] = null;
			continue;
		}
		if (!Object.hasOwn(before, k)) {
			patch[k] = after[k];
			continue;
		}
		const a = before[k], b = after[k];
		if (object(a) && object(b)) {
			const nested = delta(a, b);
			if (Object.keys(nested).length) patch[k] = nested;
		} else if (encode(a) !== encode(b)) patch[k] = b;
	}
	return patch;
}
// A missing key on an existing bucket is a raw deletion. Replacing the
// bucket by assignment is a whole-value operation, including omitted keys.
function buckets(item: Document, seen = new WeakSet<object>()) {
	seen.add(item);
	for (const value of Object.values(item)) if (plain(value) && !seen.has(value)) buckets(value, seen);
	return seen;
}
function checkRemoval(before: Document, item: Document, seen: WeakSet<object>, prefix = "") {
	if (!seen.has(item)) return;
	for (const key of Object.keys(before)) {
		if (!Object.hasOwn(item, key))
			throw new JsonPitError("Cannot remove " + prefix + key + " directly. Use deleteProperty or deletePropertyPath.");
		if (object(before[key]) && plain(item[key])) checkRemoval(before[key], item[key], seen, prefix + key + ".");
	}
}
function refresh(target: Document, next: Document) {
	for (const k of Object.keys(target)) if (!Object.hasOwn(next, k)) delete target[k];
	for (const [k, v] of Object.entries(next)) {
		if (Object.hasOwn(target, k) && plain(target[k]) && object(v)) refresh(target[k], v);
		else Object.defineProperty(target, k, { value: v, writable: true, configurable: true, enumerable: true });
	}
}
export class Pit extends JsonPitBase implements Iterable<PitItems> {
	private histories = new Map<string, PitItems>();
	private dirty: Row[] = [];
	private live = new Map<string, { item: PitItem; before: Document; seen: WeakSet<object> }>();
	private enabled = false;
	private seenCanonical = false;
	private closed = false;
	private saving = false;
	private readonly retainWindow: boolean;
	constructor(
		directory: RaiPath,
		options: { retainWindow?: boolean; readOnly?: boolean; unflagged?: boolean } = {},
	) {
		super(directory, options.readOnly ?? false, options.unflagged ?? false);
		this.retainWindow = options.retainWindow ?? false;
		this.reload();
	}
	private check(write = false) {
		if (this.closed || this.saving) throw new JsonPitError("Pit closed or busy");
		if (write && this.readOnly) throw new JsonPitError("Read-only pit");
	}
	private ingest(row: Row) {
		let h = this.histories.get(row.Id);
		if (!h) {
			h = new PitItems(row.Id);
			this.histories.set(row.Id, h);
		}
		return h.push(row);
	}
	private update(id: string) {
		const tracked = this.live.get(id);
		if (!tracked) return;
		const next = this.histories.get(id)?.project();
		if (!next) {
			this.live.delete(id);
			return;
		}
		refresh(tracked.item, next);
		tracked.before = copy(next);
		tracked.seen = buckets(tracked.item);
	}
	private track(id: string, item: PitItem) {
		this.live.set(id, { item, before: copy(item), seen: buckets(item) });
		removeProperty.set(item, (keys) => {
			this.check(true);
			this.flush();
			if (this.live.get(id)?.item !== item) throw new JsonPitError("Stale item");
			let current: any = item;
			for (const key of keys) {
				if (!object(current)) throw new JsonPitError("Cannot traverse non-object property");
				if (!Object.hasOwn(current, key)) return;
				current = current[key];
			}
			let patch: any = keys.length === 1 && keys[0] === "Note" ? "" : null;
			for (const key of keys.reverse()) patch = { [key]: patch };
			this.append({ Id: id, ...patch, Modified: now(), Deleted: false });
		});
	}
	private flush() {
		for (const [id, state] of this.live) {
			const { item, before, seen } = state;
			let patch: Document;
			try {
				const current = businessData(item);
				rejectNullProperties(current);
				checkRemoval(before, item, seen);
				patch = delta(before, current);
				if (reserved.some((k) => Object.hasOwn(patch, k))) {
					throw new ProtectedAttributeError("Engine metadata changed");
				}
				encode(patch);
			} catch (error) {
				refresh(item, copy(before));
				state.seen = buckets(item);
				throw error;
			}
			if (Object.keys(patch).length) this.append({ Id: id, ...patch, Modified: now(), Deleted: false });
		}
	}
	private append(row: Row) {
		// Mirror JsonPit.AppendFragment only on live writes. Replay must preserve
		// historical revisions, even when two payloads differ only in time.
		const latest = this.histories.get(row.Id)?.history[0];
		if (latest && encode({ ...latest, Modified: row.Modified }) === encode(row)) return false;
		const snapshot = rowOf(copy(row));
		if (!this.ingest(snapshot)) return false;
		this.dirty.push(snapshot);
		this.update(row.Id);
		return true;
	}
	private load() {
		const snap = this.file.snapshot();
		if (this.seenCanonical && snap.text === undefined) {
			throw new JsonPitError("Canonical pit disappeared during session");
		}
		this.seenCanonical ||= snap.text !== undefined;
		if (this.enabled && !snap.enabled) throw new Error("Pit format downgrade");
		const rows = [...snap.rows, ...this.file.changes().flatMap((f) => f.rows), ...this.dirty];
		if (!snap.enabled && rows.some((r) => r[marker])) throw new Error("Decision requires JsonPit/4.8");
		this.enabled = snap.enabled;
		this.histories = new Map();
		for (const row of rows) this.ingest(row);
		for (const id of this.live.keys()) this.update(id);
		return snap.text;
	}
	reload() {
		this.check();
		this.flush();
		this.load();
		return true;
	}
	[Symbol.iterator]() {
		this.check();
		this.flush();
		return this.histories.values();
	}
	add(item: Document) {
		this.check(true);
		if (this.live.get(item.Id)?.item === item) {
			this.flush();
			return false;
		}
		const values = businessData(item);
		if (!plain(values)) throw new JsonPitError("Expected an item object");
		rejectNullProperties(values);
		if (["Modified", "Deleted", marker].some((k) => Object.hasOwn(values, k))) {
			throw new ProtectedAttributeError("Use a fresh sparse delta");
		}
		this.flush();
		const added = this.append({ ...values, Id: values.Id, Modified: now(), Deleted: false });
		if (item instanceof PitItem && !this.live.has(item.Id)) {
			refresh(item, values);
			this.track(item.Id, item);
			this.update(item.Id);
		}
		return added;
	}
	deleteItem(id: string) {
		this.check(true);
		this.flush();
		return this.append({ Id: id, Modified: now(), Deleted: true });
	}
	get(id: string) {
		this.check();
		this.flush();
		if (this.readOnly) return this.histories.get(id)?.project() ?? null;
		const live = this.live.get(id);
		if (live) return live.item;
		const item = this.histories.get(id)?.project() ?? null;
		if (item) this.track(id, item);
		return item;
	}
	getWithout(id: string, ids: string[], at?: string) {
		if (!ids.length) throw new Error("RevisionId required");
		return this.query(id, { without: ids, at });
	}
	query(id?: string, q: Query = {}) {
		this.check();
		this.flush();
		if (id !== undefined && q.where !== undefined) {
			throw new Error("ItemId and --where are mutually exclusive");
		}
		if (q.at) ticks(q.at);
		const filter = predicate(q.where), project = projection(q.select);
		const histories = [...this.histories.values()].filter((h) => id === undefined || h.id === id).sort((
			a,
			b,
		) => ordinal(a.id, b.id));
		const omit = new Set(q.without);
		for (const key of omit) {
			const matches = histories.flatMap((h) => h.history).filter((r) =>
				!r[marker] && (!q.at || ticks(r.Modified) <= ticks(q.at)) && revisionId(r) === key
			);
			if (matches.length !== 1) throw new Error("RevisionId unavailable or ambiguous");
		}
		const items = histories.map((h) => h.project(q.at, omit, q.withDeleted)).filter((v): v is PitItem =>
			!!v && filter(v)
		).map(project);
		if (id === undefined) return items;
		if (!items.length) throw new Error("Item not found");
		return items[0];
	}
	history(id: string, options: boolean | { revisions?: boolean } = false) {
		const revisions = typeof options === "boolean" ? options : options.revisions;
		this.check();
		this.flush();
		const h = this.histories.get(id);
		if (!h) throw new Error("Item not found");
		return revisions ? h.audit() : copy(h.history.filter((r) => !r[marker]));
	}
	private async commit(force: boolean, activate = false) {
		this.check(true);
		this.flush();
		if (!force && !this.dirty.length) return new PitSaveResult("NothingToWrite");
		const cloud = this.unflagged ? undefined : Os.cloudFor(this.directory);
		const ticket = new Ticket(this.directory);
		this.directory.mkdir();
		this.saving = true;
		try {
			const master = this.unflagged || await ticket.acquire(cloud);
			const owns = () => this.unflagged || ticket.owns();
			const publish = () => {
				const count = this.dirty.length;
				if (count) this.file.publish(this.dirty);
				this.dirty = [];
				return new PitSaveResult(count ? "PublishedAsChanges" : "NothingToWrite", count);
			};
			if (!master) return publish();
			this.flush();
			const original = this.load();
			const groups = [...this.histories.values()].sort((a, b) => ordinal(a.id, b.id)).map((h) => h.history);
			const text = encode(this.enabled || activate ? { Format: format, Histories: groups } : groups);
			if (cloud) this.file.publish(this.dirty);
			if (this.file.snapshot().text !== original || !owns()) return publish();
			new TextFile(this.directory, this.file.filename).writeInPlace(text);
			if (this.file.snapshot().text !== text) throw new Error("Canonical verification failed");
			this.seenCanonical = true;
			this.enabled ||= activate;
			this.dirty = [];
			this.file.account(owns);
			return new PitSaveResult("Wrote");
		} finally {
			this.saving = false;
			ticket.release(this.retainWindow);
		}
	}
	saveWithOutcome(force = false) {
		return this.commit(force);
	}
	save() {
		return this.commit(false);
	}
	async maintain(apply = false) {
		this.check();
		if (!apply) return { pending: this.file.changes().length };
		const result = await this.commit(true);
		return { pending: this.file.changes().length, ...result };
	}
	private async decide(id: string, key: string, reason: string, revoke: boolean) {
		this.check(true);
		this.flush();
		if (this.unflagged || !reason.trim() || this.dirty.length) {
			throw new Error("Save changes and supply a reason on a flagged pit");
		}
		const status = () => {
			const history = this.histories.get(id);
			if (!history || history.history.filter((r) => !r[marker] && revisionId(r) === key).length !== 1) {
				throw new Error("RevisionId unavailable");
			}
			return history.revoked().has(key);
		};
		const result = (Outcome: string) => ({
			RevisionId: key,
			Outcome,
			Status: status() ? "Revoked" : "Active",
		});
		if (status() === revoke) return result("Unchanged");
		if (!this.enabled) {
			if (process.env.RAIKEEP_ENABLE_REVOCATIONS !== "1") {
				throw new Error("Activation requires RAIKEEP_ENABLE_REVOCATIONS=1");
			}
			if ((await this.commit(true, true)).outcome !== "Wrote" || !this.file.snapshot().enabled) {
				throw new Error("Activation requires master");
			}
			status();
		}
		this.append({
			Id: id,
			Modified: now(),
			Deleted: false,
			[marker]: {
				Format: format,
				RevisionId: key,
				Action: revoke ? "Revoke" : "Reinstate",
				DecisionId: "d1-" + randomUUID().replaceAll("-", ""),
				Actor: owner,
				Reason: reason,
			},
		});
		return result((await this.save()).outcome);
	}
	revoke(id: string, key: string, reason: string) {
		return this.decide(id, key, reason, true);
	}
	reinstate(id: string, key: string, reason: string) {
		return this.decide(id, key, reason, false);
	}
	dispose() {
		if (this.closed) return;
		this.check();
		this.flush();
		if (this.dirty.length) throw new Error("Save before disposal");
		this.closed = true;
	}
	[Symbol.dispose]() {
		this.dispose();
	}
	async [Symbol.asyncDispose]() {
		if (!this.closed && !this.readOnly) await this.save();
		this.dispose();
	}
}
