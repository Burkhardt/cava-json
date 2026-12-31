<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Burkhardt/cava-json/main/assets/cava-badge-dark.svg">
  <img alt="cava-json" width="128" src="https://raw.githubusercontent.com/Burkhardt/cava-json/main/assets/cava-badge-red.svg">
</picture>
</p>

# Cava · `@raikeep/cava-json`

[![npm](https://img.shields.io/npm/v/@raikeep/cava-json)](https://www.npmjs.com/package/@raikeep/cava-json) [![license](https://img.shields.io/npm/l/@raikeep/cava-json)](https://github.com/Burkhardt/cava-json/blob/main/LICENSE)

Read history, query records and append sparse changes to JsonPit stores from TypeScript or the cava CLI.

## Install

The public preview is available with `npm install @raikeep/cava-json@bootstrap @raikeep/lastro@bootstrap`.
Use Node.js 22.14 or newer. Once the coordinated release is available, install it with

```sh
npm install @raikeep/cava-json@5.2.2 @raikeep/lastro@5.2.2
```

Deno can import `npm:@raikeep/cava-json@5.2.2`. For the preview use
`npm:@raikeep/cava-json@0.0.0-bootstrap.0`.

For a source checkout before the release, build the matching Lastro checkout
first. With the repositories side by side, run the following from `cava-json`.

```sh
npm --prefix ../lastro ci
npm --prefix ../lastro run build
npm install --no-save ../lastro
npm test
```

## Find a command

Run `cava -h` for the full command list and `cava grep -h` for search options.
Use `-n` to suppress the terminal heading. Use `--json` for scripts.
The 4.9.0 checkout includes the expanded interface. The original bootstrap
preview has limited help and fewer commands.

## Try a local pit

Run these commands in a scratch project. The explicit root keeps the example
away from your configured cloud drives.

```sh
root=$(mktemp -d)
printf '%s\n' '{"Id":"Max","Team":"Blue","Lap":1}' | npx cava add Driver --source - --pitroot "$root"
printf '%s\n' '{"Id":"Max","Lap":2}' | npx cava add Driver --source - --pitroot "$root"
npx cava get Driver Max --select Team,Lap --pitroot "$root" --json
npx cava history Driver Max --revisions --pitroot "$root" --json
```

The second change updates the lap and preserves the team. Use `--patch`
when every ID must already exist. Avoid reading a whole record and writing
a modified copy back over other writers’ changes.

## Query from TypeScript

Pass the directory containing `Driver.pit` as the first argument to this script.

```ts
import { RaiPath } from "@raikeep/lastro";
import { Pit } from "@raikeep/cava-json";

const drivers = new Pit(new RaiPath(process.argv[2]), { readOnly: true });
console.log(drivers.query(undefined, {
  where: "Team == 'Blue'",
  select: "Id,Lap",
}));
drivers.dispose();
```

## History and recovery

- Use `get --at` for a historical projection or `get --without` with a full revision ID to preview an exclusion.
- Use `history --revisions` to inspect decisions. First activation of revocations requires compatible readers across the fleet and explicit opt-in.
- A save can publish a ChangeFile while another writer holds the ticket. Read through the engine to include pending changes.
- Use `maintain` to inspect pending work. Only `maintain --apply` requests a maintenance write.

**Preview status** — Use disposable local data until two-host recovery has
been verified for this engine.

---

[RAIkeep](https://github.com/Burkhardt/RAIkeep) · [Lastro](https://github.com/Burkhardt/lastro) · [Bitola](https://github.com/Burkhardt/bitola) · [Report an issue](https://github.com/Burkhardt/cava-json/issues) · [Apache 2.0](https://github.com/Burkhardt/cava-json/blob/main/LICENSE)

### Item identity

`PitItem.id`, `PitItem.Id` and `PitItems.id` expose Lastro's `ItemId`
type. The serialized representation remains a string. Existing callers
can continue supplying ordinary strings.

## Sparse changes and explicit deletion

A patch merges objects recursively. Assigning a property replaces that value,
including its nested fields. An empty list replaces the previous list.
Omit unchanged keys. A null property rejects the change. Delete a property
explicitly on the live item or use the CLI `delete-property` command.

See the [migration examples and history contract](https://github.com/Burkhardt/RAIkeep/blob/main/doc/DECISION_CR124_Explicit_Deletion_and_Migration.md).
