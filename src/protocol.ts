import { removeProperty } from "./mutation.js";
import { itemId, type ItemId } from "@raikeep/lastro";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
export class JsonPitError extends Error {}
export class PitCorruptError extends JsonPitError {}
export class ProtectedAttributeError extends JsonPitError {}
export const format = "JsonPit/4.8", marker = "$JsonPitDecision";
export type Document = Record<string, any>;
export type Row = Document & { Id: string; Modified: string; Deleted: boolean };
export const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const epoch = 621355968000000000n;
export function ticks(s: string) {
	const match = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,7}))?(?:Z|[+-]\d\d:\d\d)$/.exec(s);
	if (!match || !Number.isFinite(Date.parse(s))) throw new PitCorruptError("Invalid timestamp " + s);
	return epoch + BigInt(Date.parse(s)) * 10000n + BigInt((match[1] ?? "").padEnd(7, "0").slice(3));
}
export function iso(t: bigint) {
	const n = t - epoch;
	const tail = (n % 10000n + 10000n) % 10000n;
	return new Date(Number((n - tail) / 10000n)).toISOString().slice(0, -1) + String(tail).padStart(4, "0") +
		"Z";
}
let last = 0n;
export function now() {
	const t = BigInt(Date.now()) * 10000n + epoch;
	last = t > last ? t : last + 1n;
	return iso(last);
}
// Preserve integral double tokens (1.0) separately from JSON integer tokens (1).
class Real extends Number {}
export function decode(text: string): any {
	return JSON.parse(text, (_key: string, v: any, ctx?: { source: string }) => {
		if (typeof v !== "number") return v;
		if (!ctx?.source) throw new Error("Lossless JSON requires reviver source support");
		if (/[.eE]/.test(ctx.source)) {
			if (!Number.isFinite(v)) throw new Error("Non-finite number");
			return new Real(v);
		}
		return Number.isSafeInteger(v) ? v : BigInt(ctx.source);
	});
}
export function object(v: any): v is Document {
	return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Real);
}
export function encode(v: any, tag = false): string {
	if (v === null) return tag ? "n" : "null";
	if (typeof v === "boolean") return tag ? (v ? "t" : "f") : String(v);
	if (typeof v === "string") return tag ? "s" + Buffer.from(v).toString("hex") + ";" : JSON.stringify(v);
	if (typeof v === "bigint" || typeof v === "number" && Number.isInteger(v)) {
		if (typeof v === "number" && !Number.isSafeInteger(v)) throw new Error("Unsafe JSON integer");
		return tag ? "i" + v + ";" : String(v);
	}
	if (v instanceof Real || typeof v === "number") {
		const n = Number(v);
		if (!Number.isFinite(n)) throw new Error("Non-finite value");
		if (!tag) return Object.is(n, -0) ? "-0.0" : String(n) + (/^-?\d+$/.test(String(n)) ? ".0" : "");
		const b = Buffer.alloc(8);
		b.writeDoubleBE(n);
		return "d" + b.toString("hex") + ";";
	}
	if (Array.isArray(v)) return "[" + v.map((x) => encode(x, tag)).join(tag ? "" : ",") + "]";
	if (!object(v)) throw new Error("Unsupported JSON value");
	return "{" +
		Object.keys(v).sort().map((k) => encode(k, tag) + (tag ? "" : ":") + encode(v[k], tag)).join(
			tag ? "" : ",",
		) + "}";
}
export function revisionId(row: Row) {
	return "r1-" + hash(encode({ ...row, Modified: ticks(row.Modified) }, true));
}
export function copy<T>(v: T): T {
	return decode(encode(v));
}
export function rowOf(v: any): Row & { Id: ItemId } {
	if (!object(v) || typeof v.Id !== "string" || !v.Id.trim() || typeof (v.Deleted ?? false) !== "boolean") {
		throw new PitCorruptError("Invalid fragment");
	}
	const row = { ...v, Id: itemId(v.Id), Modified: iso(ticks(v.Modified)), Deleted: v.Deleted ?? false };
	const d = v[marker];
	if (
		d !== undefined &&
		(!object(d) || d.Format !== format || Object.keys(row).length !== 4 || row.Deleted ||
			Object.keys(d).length !== 6 || !["Revoke", "Reinstate"].includes(d.Action) ||
			!/^d1-[a-f0-9]{32}$/.test(d.DecisionId) || !/^r1-[a-f0-9]{64}$/.test(d.RevisionId) ||
			typeof d.Reason !== "string" || !d.Reason.trim() || typeof d.Actor !== "string" || !d.Actor.trim())
	) throw new PitCorruptError("Invalid revision decision");
	return row;
}
export const ordinal = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function merge(target: Document, patch: Document): boolean {
	let removed = false;
	for (const [key, v] of Object.entries(patch)) {
		if (v === null) {
			delete target[key];
			removed = true;
			continue;
		}
		let value = v;
		if (object(v)) {
			const nested = Object.hasOwn(target, key) && object(target[key]) ? target[key] : Object.create(null);
			const tombstone = merge(nested, v);
			removed ||= tombstone;
			if (tombstone && !Object.keys(nested).length) {
				delete target[key];
				continue;
			}
			value = nested;
		}
		Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
	}
	return removed;
}
// Normalize only client data. Historical encoding and RevisionId bytes stay untouched.
export function businessData(value: any, path = "$", stack = new Set<object>()): any {
	if (value === undefined || typeof value === "function" || typeof value === "symbol")
		throw new JsonPitError("Unsupported JSON value at " + path);
	if (value === null || typeof value !== "object" || value instanceof Real) return value;
	if (stack.has(value)) throw new JsonPitError("Circular value at " + path);
	stack.add(value);
	try {
		if (typeof value.toJSON === "function") return businessData(value.toJSON(), path, stack);
		if (Array.isArray(value)) return Array.from(value, (v, i) => businessData(v, path + "[" + i + "]", stack));
		if (!plain(value) && !(value instanceof PitItem))
			throw new JsonPitError("Unsupported JSON value at " + path + ". Supply plain data or implement toJSON().");
		const result = Object.create(null);
		for (const [key, v] of Object.entries(value)) result[key] = businessData(v, path + "." + key, stack);
		return result;
	} finally {
		stack.delete(value);
	}
}

export function plain(value: any) {
	return object(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

export class NullPropertyError extends JsonPitError {}
export function rejectNullProperties(value: Document, prefix = "") {
	for (const [key, v] of Object.entries(value)) {
		const path = prefix + key;
		if (v === null) throw new NullPropertyError("Property '" + path + "' cannot be null. Omit it or use deletePropertyPath.");
		if (object(v)) rejectNullProperties(v, path + ".");
	}
}

export class PitItem {
	declare Id: ItemId;
	[key: string]: any;
	constructor(data: Document | string) {
		const values = typeof data === "string" ? { Id: data } : copy(businessData(data));
		if (!object(values)) throw new JsonPitError("Expected an item object");
		rejectNullProperties(values);
		Object.defineProperties(this, Object.getOwnPropertyDescriptors(values));
	}
	// A detached item's default must stay out of the enumerable change payload.
	get Note(): string { return ""; }
	set Note(value: string) {
		if (value == null) throw new NullPropertyError("Note cannot be null.");
		Object.defineProperty(this, "Note", { value, writable: true, enumerable: true, configurable: true });
	}
	get id() {
		return this.Id;
	}
	extendWith(patch: Document) {
		const values = copy(businessData(patch));
		if (!object(values)) throw new JsonPitError("Expected a patch object");
		rejectNullProperties(values);
		for (const key of Object.keys(values)) {
			if (["Id", "Modified", "Deleted", marker, "__proto__"].includes(key)) {
				throw new ProtectedAttributeError(key);
			}
		}
		merge(this, values);
		return this;
	}
	deleteProperty(name: string) {
		return removeKeys(this, [name]);
	}
	deletePropertyPath(path: string) {
		return removeKeys(this, path.split("."));
	}
}

function removeKeys(item: PitItem, keys: string[]) {
	if (keys.some((k) => !k || ["constructor", "__proto__", "prototype"].includes(k))) {
		throw new Error("Invalid path");
	}
	if (["Id", "Modified", "Deleted", marker].includes(keys[0])) throw new ProtectedAttributeError(keys[0]);
	const remove = removeProperty.get(item);
	if (remove) {
		remove(keys);
		return item;
	}
	let target: Document = item;
	for (const k of keys.slice(0, -1)) target = target[k] ??= {};
	target[keys.at(-1)!] = null;
	return item;
}
export class PitItems {
	readonly history: Row[] = [];
	private keys = new Set<string>();
	readonly id: ItemId;
	constructor(id: string) { this.id = itemId(id); }
	push(row: Row) {
		const id = revisionId(row);
		if (this.keys.has(id)) return false;
		this.keys.add(id);
		this.history.push(row);
		this.history.sort((a, b) =>
			ordinal(b.Modified, a.Modified) || Object.keys(a).length - Object.keys(b).length ||
			ordinal(encode(a), encode(b))
		);
		return true;
	}
	revoked(rows = this.history) {
		const winners = new Map<string, Row>();
		for (const row of rows) {
			const d = row[marker];
			if (!d) continue;
			const old = winners.get(d.RevisionId);
			const rank = (r: Row) =>
				r.Modified + (r[marker].Action === "Revoke" ? "1" : "0") + r[marker].DecisionId;
			if (!old || rank(row) > rank(old)) winners.set(d.RevisionId, row);
		}
		return new Set([...winners].filter(([, r]) => r[marker].Action === "Revoke").map(([id]) => id));
	}
	project(at?: string, omit = new Set<string>(), deleted = false) {
		const rows = at ? this.history.filter((r) => ticks(r.Modified) <= ticks(at)) : this.history;
		const excluded = this.revoked(rows);
		let state: Document | undefined;
		for (const r of [...rows].reverse()) {
			if (r[marker] || omit.has(revisionId(r)) || excluded.has(revisionId(r))) continue;
			if (r.Deleted) {
				state = deleted ? { Id: r.Id, Deleted: true, Modified: r.Modified } : undefined;
				continue;
			}
			if (!state || state.Deleted) state = {};
			merge(state, r);
		}
		if (!state) return null;
		// Fill in the projection only. Original rows retain their revision identities.
		state.Note = String(state.Note ?? "");
		return new PitItem(state);
	}
	audit() {
		const removed = this.revoked();
		return {
			Revisions: this.history.filter((r) => !r[marker]).map((Fragment) => {
				const key = revisionId(Fragment);
				return { RevisionId: key, Status: removed.has(key) ? "Revoked" : "Active", Fragment: copy(Fragment) };
			}),
			Decisions: this.history.filter((r) => r[marker]).map((r) => ({
				...r[marker],
				Id: r.Id,
				Modified: r.Modified,
			})),
		};
	}
}
export function* batches(rows: Row[]) {
	if (rows.length === 1) {
		yield { text: encode([rows]), stamp: ticks(rows[0].Modified) };
		return;
	}
	let group: string[] = [], size = 2, stamp = 0n;
	for (const row of [...rows].sort((a, b) => ordinal(a.Id, b.Id) || ordinal(b.Modified, a.Modified))) {
		const text = encode(row), bytes = Buffer.byteLength(text);
		if (group.length && (group.length === 256 || size + 1 + bytes > 262144)) {
			yield { text: "[" + group.join(",") + "]", stamp };
			group = [];
			size = 2;
			stamp = 0n;
		}
		size += bytes + Number(group.length > 0);
		group.push(text);
		const t = ticks(row.Modified);
		if (t > stamp) stamp = t;
	}
	if (group.length) yield { text: "[" + group.join(",") + "]", stamp };
}
