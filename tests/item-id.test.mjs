import { test } from "node:test";
import assert from "node:assert/strict";
import { PitItem, PitItems, rowOf } from "../dist/index.js";

test("Item IDs remain strings without rewriting historical identity", () => {
	const id="tenant:Name/Cafe\u0301";
	assert.equal(new PitItem(id).id, id);
	assert.equal(new PitItems(id).id, id);
	assert.equal(rowOf({Id:id, Modified:"2026-01-01T00:00:00Z"}).Id,id);
});
