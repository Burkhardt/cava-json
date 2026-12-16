import { Document, JsonPitError } from "./protocol.js";
import JSON5 from "json5";
function parts(path: string) {
	if (!/^\.?[\p{L}_][\p{L}\d_-]*(?:\.[\p{L}_][\p{L}\d_-]*|\[\d+\])*$/u.test(path)) {
		throw new JsonPitError("Invalid path " + path);
	}
	return path.match(/[^.[\]]+/g)!;
}
function value(item: Document, path: string[]) {
	let v: any = item;
	for (const k of path) {
		if (v === null || typeof v !== "object" || !Object.hasOwn(v, k)) return null;
		v = v[k];
	}
	return v instanceof Number ? v.valueOf() : v;
}
export function projection(expr?: string) {
	if (expr === undefined) return (item: Document) => item;
	const paths = expr.split(",").map((s) => parts(s.trim())).sort((a, b) => b.length - a.length);
	if (paths.length === 1) return (item: Document) => value(item, paths[0]);
	if (expr.includes("[")) throw new Error("Multiple selections require dot paths");
	return (item: Document) => {
		const result = Object.create(null);
		for (const path of paths) {
			let target = result;
			for (const key of path.slice(0, -1)) target = target[key] ??= Object.create(null);
			target[path.at(-1)!] = value(item, path);
		}
		return result;
	};
}
type Filter = (item: Document) => boolean;
export function predicate(expr?: string): Filter {
	if (expr === undefined) return () => true;
	const token =
		/\s*(\.?[\p{L}_][\p{L}\d_-]*(?:\.[\p{L}_][\p{L}\d_-]*|\[\d+\])*|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|==|!=|<=|>=|[<>!()]|&&|\|\|)/uy;
	const tokens: string[] = [];
	expr = expr.trim();
	while (token.lastIndex < expr.length) {
		const match = token.exec(expr);
		if (!match || tokens.length >= 256) throw new Error("Invalid --where expression");
		tokens.push(match[1]);
	}
	let i = 0;
	function take() {
		if (i >= tokens.length) throw new Error("Incomplete predicate");
		return tokens[i++];
	}
	function parse(level = 0): Filter {
		if (level < 2) {
			const ops = level ? ["and", "&&"] : ["or", "||"];
			const children = [parse(level + 1)];
			while (ops.includes(tokens[i])) {
				take();
				children.push(parse(level + 1));
			}
			return (item) => level ? children.every((f) => f(item)) : children.some((f) => f(item));
		}
		const first = take();
		if (first === "!" || first === "not") {
			const f = parse(2);
			return (item) => !f(item);
		}
		if (first === "(") {
			const f = parse();
			if (take() !== ")") throw new Error("Missing )");
			return f;
		}
		const path = parts(first), op = take(), literal = take();
		if (
			!["==", "!=", "contains", "startswith", "<", ">", "<=", ">="].includes(op) ||
			!/^(['"0-9-]|true$|false$|null$)/.test(literal)
		) throw new Error("Invalid comparison");
		const right = JSON5.parse(literal);
		return (item) => {
			const left = value(item, path);
			if (op === "==" || op === "!=") return (left === right) === (op === "==");
			if (typeof left !== typeof right) return false;
			if (op === "contains" || op === "startswith") {
				return typeof left === "string" &&
					(op === "contains" ? left.includes(right) : left.startsWith(right));
			}
			if (typeof left !== "number" && typeof left !== "string") return false;
			return op === "<"
				? left < right
				: op === ">"
				? left > right
				: op === ">="
				? left >= right
				: left <= right;
		};
	}
	const f = parse();
	if (i !== tokens.length) throw new Error("Unexpected token");
	return f;
}
