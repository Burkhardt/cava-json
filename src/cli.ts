#!/usr/bin/env node
import { version } from "./version.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Os, RaiPath, segment } from "@raikeep/lastro";
import { decode, encode, Pit, Query } from "./index.js";
async function run() {
	const args = process.argv.slice(2);
	if (args.includes("--version") || args.includes("-v")) return console.log("cava v" + version);
	if (!args.length || args.includes("-h") || args.includes("--help")) {
		return console.log(`cava <command> <PitName> [-r <root> | -c <provider>] [--json] [-n]
 get [ItemId] [--where expression] [--select fields] [--at timestamp] [--without RevisionId] [--with-deleted] [--wwwa]
 history ItemId [--revisions]
 seed|add --source <file|-> [--patch|-x|--id-exists]
 revoke|reinstate ItemId RevisionId --reason text
 maintain [--apply]`);
	}
	const words: string[] = [], q: Query = { without: [] };
	let root = "",
		cloud = "",
		source = "",
		reason = "",
		revisions = false,
		apply = false,
		patch = false,
		wwwa = false;
	function value() {
		const val = args.shift();
		if (!val) throw new Error("Missing option value");
		return val;
	}
	while (args.length) {
		const key = value();
		switch (key) {
			case "-r":
			case "--root":
				root = value();
				break;
			case "-c":
			case "--cloud":
				cloud = value();
				break;
			case "-n":
			case "--nologo":
			case "--json":
				break;
			case "--source":
			case "-s":
				source = value();
				break;
			case "--reason":
				reason = value();
				break;
			case "--at":
				q.at = value();
				break;
			case "--without":
				q.without!.push(value());
				break;
			case "--with-deleted":
				q.withDeleted = true;
				break;
			case "--where":
				q.where = value();
				break;
			case "--select":
				q.select = value();
				break;
			case "--wwwa":
				wwwa = true;
				break;
			case "--revisions":
				revisions = true;
				break;
			case "--apply":
				apply = true;
				break;
			case "-x":
			case "--patch":
			case "--id-exists":
			case "--require-existing":
				patch = true;
				break;
			default:
				if (key.startsWith("-")) throw new Error("Unknown option " + key);
				words.push(key);
		}
	}
	const [verb, name, id, key] = words;
	if (root && cloud) throw new Error("Choose a single root");
	const base = root ? new RaiPath(resolve(root)) : Os.CloudRoot(cloud || Os.LiveDataCloud).join("JsonPit");
	if (wwwa) {
		if (verb !== "get" || name) throw new Error("Expected get --wwwa");
		return Object.fromEntries(
			["Person", "Object", "Place", "Activity"].map(
				(n) => [n, new Pit(base.join(n), { readOnly: true }).query(undefined, q)],
			),
		);
	}
	if (
		!name || words.length > 4 ||
		!["get", "history", "seed", "add", "revoke", "reinstate", "maintain"].includes(verb)
	) throw new Error("Expected command and pit name");
	const dir = base.name === name ? base : base.join(segment(name));
	const pit = new Pit(dir, { readOnly: ["get", "history"].includes(verb) || verb === "maintain" && !apply });
	if (verb === "get" && !key) return pit.query(id, q);
	if (verb === "history" && id && !key) return pit.history(id, revisions);
	if (verb === "maintain" && !id) return pit.maintain(apply);
	if ((verb === "revoke" || verb === "reinstate") && id && key) return pit[verb](id, key, reason);
	if ((verb === "seed" || verb === "add") && source && !id) {
		const data = decode(readFileSync(source === "-" ? 0 : source, "utf8"));
		const rows = Array.isArray(data) ? data : data.Id ? [data] : Object.entries(data).map(([Id, row]) => {
			if (!row || typeof row !== "object" || Array.isArray(row) || ("Id" in row && row.Id !== Id)) {
				throw new Error("Invalid keyed entry");
			}
			return { ...row, Id };
		});
		if (!rows.length || rows.some((r) => !r?.Id || patch && !pit.get(r.Id))) {
			throw new Error("Invalid or missing seed target");
		}
		for (const r of rows) pit.add(r);
		return pit.save();
	}
	throw new Error("Invalid arguments for " + verb);
}
run().then((x) => {
	if (x !== undefined) console.log(encode(x));
}).catch((e) => {
	console.error(String(e));
	process.exitCode = 1;
});
