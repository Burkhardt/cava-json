#!/usr/bin/env node
import { version } from "./version.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import JSON5 from "json5";
import { itemId, CliHelpStyle, Os, RaiPath, RaiRelPath, segment, TextFile } from "@raikeep/lastro";
import { marker, rejectNullProperties, decode, Document, encode, iso, object, Pit, Query, ticks } from "./index.js";
import { help, providers as configuredProviders } from "./help.js";
import { audit, maintenance } from "./maintenance.js";

const style = new CliHelpStyle(), quartet = ["Person", "Object", "Place", "Activity"];
const aliases = new Map(
	Object.entries({ ls: "list", add: "seed", del: "delete-item", "del-prop": "delete-property" }),
);
const switches = new Map(Object.entries({
	"-r": "pitroot",
	"--root": "pitroot",
	"-c": "cloud",
	"--cloudprovider": "cloud",
	"-s": "source",
	"-n": "nologo",
	"-b": "debug",
	"-w": "window",
	"--retain-window": "window",
	"--require-exist": "patch",
	"-x": "patch",
	"--require-existing": "patch",
	"--id-exists": "patch",
	"-a": "all",
	"-l": "long",
	"-i": "ignore-case",
	"-p": "property",
	"--export": "out-dir",
}));
const options: Record<string, string> = {
	list: "all long",
	get: "where select at without with-deleted wwwa",
	seed: "source patch wwwa",
	export: "out-dir at wwwa",
	grep: "ignore-case regex property at with-deleted",
	history: "revisions",
	revoke: "reason",
	reinstate: "reason",
	audit: "machine level wwwa",
	"delete-item": "",
	"delete-property": "",
	maintain: "wwwa apply prune-process-flags older-than repair-legacy-extensions archive-events",
};
const takesValue = new Set(
	"pitroot cloud source reason where select at without out-dir property machine level older-than".split(" "),
);
function parse(args: string[]) {
	const words: string[] = [],
		flags = new Set<string>(),
		values: Record<string, string> = Object.create(null),
		without: string[] = [];
	let verb = "";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg.startsWith("-")) {
			if (!verb) verb = aliases.get(arg) ?? arg;
			else words.push(arg);
			continue;
		}
		if (verb === "list" && (arg === "-la" || arg === "-al")) {
			flags.add("all");
			flags.add("long");
			continue;
		}
		const key = arg === "-e"
			? (verb === "grep" ? "regex" : "out-dir")
			: switches.get(arg) ?? (arg.startsWith("--") ? arg.slice(2) : arg);
		if (takesValue.has(key)) {
			const val = args[++i];
			if (!val || val.startsWith("-") && !(key === "source" && val === "-")) {
				throw Error("Missing value for " + arg);
			}
			if (key === "without") without.push(val);
			else values[key] = val;
		}
		flags.add(key);
	}
	if (!Object.hasOwn(options, verb)) {
		if (verb && values["out-dir"]) {
			words.unshift(verb);
			verb = "export";
		} else if (verb && values.source) {
			words.unshift(verb);
			verb = "seed";
		} else throw Error("Expected a command");
	}
	const allowed = new Set(("pitroot cloud nologo debug window json " + options[verb]).split(" "));
	if (verb === "list") {
		allowed.delete("json");
		allowed.delete("window");
	}
	if (verb === "seed" || verb.startsWith("delete-")) allowed.delete("json");
	for (const k of flags) if (!k || !allowed.has(k)) throw Error("Unexpected option --" + k + " for " + verb);
	return { words, verb, values, without, has: (k: string) => flags.has(k) };
}
function discover(root: RaiPath) {
	if (!existsSync(root.fullPath)) return [];
	return readdirSync(root.fullPath, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) =>
		a.name.localeCompare(b.name)
	).flatMap((d) => {
		try {
			const pit = new Pit(root.join(d.name), { readOnly: true });
			return existsSync(pit.file.fullName) ? [pit] : [];
		} catch {
			return [];
		}
	});
}
function resolveReferences(data: Record<string, Document[]>) {
	const result: Record<string, Document[]> = {};
	const lookups = Object.entries({ Who: "Person", What: "Object", Where: "Place", Activity: "Activity" }).map(
		([section, name]) => [section, new Map(data[name].map((r) => [r.Id, r]))] as const,
	);
	for (const name of quartet) {
		result[name] = data[name].map((row) => {
			const out = { ...row };
			for (const [section, lookup] of lookups) {
				if (!object(row[section])) continue;
				const rest: Document = Object.create(null);
				delete out[section];
				for (const [key, value] of Object.entries(row[section])) {
					const found = Array.isArray(value) ? value.map((id) => lookup.get(id)) : lookup.get(value);
					if (found && (!Array.isArray(found) || found.every(Boolean))) {
						Object.defineProperty(out, key, { value: found, enumerable: true, configurable: true });
					} else rest[key] = value;
				}
				if (Object.keys(rest).length) {
					out[section] = rest;
				}
			}
			return out;
		});
	}
	return result;
}
function seedRows(source: string) {
	const text = readFileSync(source === "-" ? 0 : source, "utf8").replace(/^\uFEFF/, "");
	let data;
	try {
		data = decode(text);
	} catch (e) {
		if (!(e instanceof SyntaxError)) throw e;
		data = JSON5.parse(text);
	}
	const rows: Document[] = Array.isArray(data)
		? data
		: data?.Id
		? [data]
		: Object.entries(data).map(([Id, row]) => {
			if (!object(row) || ("Id" in row && row.Id !== Id)) throw Error("Invalid keyed entry");
			return { ...row, Id };
		});
	if (!rows.length || rows.some((r) => !object(r) || typeof r.Id !== "string" || !r.Id.trim())) {
		throw Error("Invalid seed target");
	}
	for (const row of rows) {
		itemId(row.Id);
		if (["Modified", "Deleted", marker].some(key => Object.hasOwn(row, key))) {
			throw Error("Use a fresh sparse delta");
		}
		rejectNullProperties(row);
	}
	return rows;
}

async function run() {
	const args = process.argv.slice(2);
	if (args.includes("-v") || args.includes("--version")) return console.log("cava v" + version);
	if (!args.length || args.includes("-h") || args.includes("--help")) {
		if (!args.includes("-n") && !args.includes("--nologo")) console.log(style.heading("cava", version));
		console.log(help(style, aliases.get(args[0]) ?? (Object.hasOwn(options, args[0]) ? args[0] : "")));
		return;
	}
	const { verb, words, values: v, has, without } = parse(args);
	const [name, id, key] = words, wwwa = has("wwwa"), json = has("json");
	if (wwwa && verb === "seed" && (has("patch") || v.source === "-")) {
		throw Error("Bulk seed requires a directory and cannot use --patch");
	}
	if (wwwa && without.length) throw Error("--without requires one named pit.");
	if (v.at) ticks(v.at);
	const root = v.pitroot, cloud = v.cloud;
	const local = root && (isAbsolute(root) || root.startsWith(".") || !cloud && existsSync(root));
	const providers = configuredProviders();
	if (cloud && !providers.some((p) => p.toLowerCase() === cloud.toLowerCase())) {
		throw Error("Unknown cloud provider " + cloud);
	}
	function tenant(provider: string) {
		return root ? Os.CloudRoot(provider).join(new RaiRelPath(root)) : Os.CloudRoot(provider);
	}
	if (cloud && local) throw Error("Choose a tenant or an explicit local directory");
	const q: Query = { where: v.where, select: v.select, at: v.at, without, withDeleted: has("with-deleted") };
	if (!json && !has("nologo") && !["get", "history", "revoke", "reinstate"].includes(verb)) {
		console.log(style.heading("cava", version));
	}
	if (has("debug")) console.error("[cava] " + verb + " " + (root ?? cloud ?? ""));
	if (verb === "list") {
		if (!root || words.length || has("all") && cloud) {
			throw Error("Expected list -r <tenant|path> with one cloud or --all");
		}
		const all = has("all") && !local;
		const roots = local ? [undefined] : cloud ? [cloud] : providers;
		const names: string[] = [];
		for (const provider of roots) {
			const dir = provider ? tenant(provider) : new RaiPath(resolve(root));
			const found = discover(dir), path = dir.fullPath.endsWith(sep) ? dir.fullPath : dir.fullPath + sep;
			if (!found.length && provider && !cloud && !all) continue;
			if (!json) {
				console.log(
					all
						? "[" + provider + "] (" + path + "): " +
							(found.length ? found.length + " pit(s) found" : "No pits found.")
						: "Found " + found.length + " pit(s) in " +
							(local ? "local directory '" + path + "'" : "cloud '" + provider + "' (" + path + ")") + ":",
				);
			}
			for (const pit of found) {
				names.push(pit.directory.name);
				if (!json) {
					const stat = statSync(pit.file.fullName);
					const date = new Date(stat.mtimeMs - stat.mtime.getTimezoneOffset() * 60000).toISOString().slice(
						0,
						16,
					).replace("T", " ");
					console.log(
						"  " +
							(has("long")
								? pit.directory.name.padEnd(12) + "  " + ((stat.size / 1024).toFixed(1) + " KB").padStart(9) +
									"   " + date
								: pit.directory.name),
					);
				}
			}
			if (!all) break;
		}
		if (!names.length && !local && !cloud && !all && !json) {
			console.log("No pits found under tenant root '" + root + "' across configured clouds.");
		}
		return json ? names : undefined;
	}
	const base = () => local ? new RaiPath(resolve(root)) : tenant(cloud || providers[0] || Os.LiveDataCloud);
	function directory(n: string) {
		if (n.endsWith(".pit")) {
			const dir = new RaiPath(dirname(resolve(n)));
			if (basename(n) !== dir.name + ".pit") throw Error("Expected <name>/<name>.pit");
			return dir;
		}
		const parent = base();
		return parent.name === n ? parent : parent.join(segment(n));
	}
	if (verb === "grep") {
		if (!name || words.length > 2) throw Error("Expected grep <pattern> [<target>]");
		const regex = has("regex") ? new RegExp(name, has("ignore-case") ? "i" : "") : null;
		const norm = (s: string) => has("ignore-case") ? s.toLowerCase() : s;
		const dir = id?.endsWith(".pit")
			? directory(id)
			: id && id !== "."
			? (isAbsolute(id) || existsSync(id) ? new RaiPath(resolve(id)) : directory(id))
			: root || cloud
			? base()
			: new RaiPath(process.cwd());
		const single = new Pit(dir, { readOnly: true });
		const pits = existsSync(single.file.fullName) ? [single] : discover(dir), hits = [];
		if (!pits.length) throw Error("Specify an existing pit for this query.");
		for (const pit of pits) {
			for (const row of pit.query(undefined, q) as Document[]) {
				const fields = v.property
					? [v.property.split(".").reduce((x, k) => object(x) && Object.hasOwn(x, k) ? x[k] : undefined, row)]
					: Object.values(row);
				if (
					!fields.some((f) => {
						if (f === undefined) return false;
						const s = typeof f === "string" ? f : encode(f);
						return regex ? regex.test(s) : norm(s).includes(norm(name));
					})
				) continue;
				hits.push({ ...row, _pit: pit.directory.name });
				if (!json) console.log("[" + pit.directory.name + " : " + row.Id + "] " + (row.Name ?? row.Id));
			}
		}
		return json ? hits : undefined;
	}
	const count: Record<string, number> = {
		get: 1,
		history: 2,
		seed: 1,
		export: 1,
		audit: 1,
		maintain: 1,
		revoke: 3,
		reinstate: 3,
		"delete-property": 3,
		"delete-item": 2,
	};
	if (wwwa ? words.length : words.length !== count[verb] && !(verb === "get" && words.length === 2)) {
		throw Error("Invalid arguments for " + verb);
	}
	const writes = verb === "maintain" ? has("apply") : !["get", "history", "export", "audit"].includes(verb);
	if (writes && !cloud && !local && !name?.endsWith(".pit")) {
		throw Error("Supply -c <provider> or an explicit local directory path");
	}
	const dirs = (wwwa ? quartet : [name]).map(directory);
	if (verb === "audit") return audit(dirs, v.machine, v.level, json);

	const pits = dirs.map((dir) => new Pit(dir, { readOnly: !writes, retainWindow: has("window") }));
	const pit = pits[0];
	if (
		verb !== "seed" && verb !== "maintain" && !wwwa && !existsSync(pit.file.fullName) &&
		!pit.file.changes().length
	) throw Error("Pit does not exist");
	if (verb === "get" || verb === "export") {
		const data = wwwa
			? Object.fromEntries(pits.map((p) => [p.directory.name, p.query(undefined, q)]))
			: pit.query(id, q);
		if (verb === "get") return data;
		if (json === !!v["out-dir"]) throw Error("Choose --json or --out-dir");
		const rows = wwwa ? resolveReferences(data) : data;
		const result = q.at
			? { _export: { at: iso(ticks(q.at)), exported: new Date().toISOString() }, data: rows }
			: rows;
		if (json) return result;
		const dest = new TextFile(
			new RaiPath(resolve(v["out-dir"])).mkdir(),
			(wwwa ? "wwwa" : pit.directory.name) + ".json",
		);
		dest.writeAllText(encode(result));
		console.log("Exported " + dest.fullName);
		return;
	}
	if (verb === "history") return pit.history(id, has("revisions"));
	if (verb === "maintain") {
		if (!pits.some((p) => existsSync(p.file.fullName))) throw Error("No requested pit exists");
		const reports = [];
		for (const p of pits) reports.push(await maintenance(p, has, v["older-than"]));
		if (json) return wwwa ? reports : reports[0];
		for (const r of reports) {
			console.log(
				style.paint(
					"\uea74 " + r.PitFile + ": changes " + r.ChangeFilesObserved + " observed/" + r.ChangeFilesMerged +
						" merged/" + r.ChangeFilesRemoved + " removed, receipts " + r.ReceiptsCreated + " created/" +
						r.ReceiptsRemoved + " removed, flags " + r.ProcessFlagsPruned + " pruned, events " +
						r.EventFilesArchived + " archived",
					"36",
				),
			);
			for (const message of r.Deferred) console.log("Deferred: " + message);
			for (const message of r.Failures) console.error("Failed: " + message);
		}
		return;
	}
	if (verb === "revoke" || verb === "reinstate") return pit[verb](id, key, v.reason ?? "");
	if (verb === "delete-item" || verb === "delete-property") {
		const item = pit.get(id);
		if (!item) throw Error("Item not found");
		if (verb === "delete-property") {
			if (
				!key || key.split(".").some((part) => !part.trim()) ||
				["Id", "Deleted", "Modified", "$JsonPitDecision"].includes(key.split(".")[0])
			) {
				throw Error("Invalid property path");
			}
			item.deletePropertyPath(key);
		} else pit.deleteItem(id);
		await pit.save();
		const operation = verb === "delete-item"
			? "Deleted item '" + id + "'"
			: "Deleted property '" + key + "' from item '" + id + "'";
		console.log(style.paint("\ueab2 " + operation + " in " + pit.file.fullName, "92"));
		return;
	}
	if (!v.source) throw Error("Expected --source");
	const batches = pits.map((p) => {
		const stem = resolve(v.source, p.directory.name);
		const rows = seedRows(wwwa ? stem + ".json5" : v.source);
		if (has("patch") && rows.some((r) => !p.get(r.Id))) throw Error("Missing seed target");
		return { p, rows };
	}).map(({ p, rows }) => {
		const unchanged: string[] = [];
		for (const row of rows) if (!p.add(row)) unchanged.push(row.Id);
		return { p, rows, unchanged };
	});
	const results = [];
	for (const { p, rows, unchanged } of batches) {
		const result = await p.save();
		results.push(result);
		if (has("debug")) console.error("[cava] Unchanged IDs: " + encode(unchanged));
		if (!json) {
			console.log(
				"[cava] " + rows.length + " source items: " + (rows.length - unchanged.length) + " written, " +
					unchanged.length + " unchanged (Pit '" + p.directory.name + "').",
			);
		}
	}
	if (json) return wwwa ? results : results[0];
}
run().then((x) => {
	if (x !== undefined) console.log(encode(x));
}).catch((e) => {
	console.error(style.paint("CLI Error: " + e.message, "31"));
	process.exitCode = 1;
});
