# Writing a recipe

A **recipe** is a YAML file in `src/recipes/` that declares one feature: its inputs and
a small step pipeline over the shared **ops**. The compiler (`src/compile.ts`) validates
it against a meta-schema and turns it into a registry entry every surface consumes.

## Anatomy

```yaml
# maturity: live — one line on what this is
id: group.name              # kebab name; becomes the `group name` command / tool id
summary: One-line description
examples:                   # optional; first one shows in --help and MCP tool descriptions
  - drime group name arg --flag value
effects: read | write | destructive   # drives the confirm gate + MCP annotations
needs: [api, fs]            # advisory metadata
args:                       # positional on the CLI, in order
  input: { type: string, desc: what it is }
options:                    # --flags on the CLI, fields in the UI
  limit: { type: number, default: 50 }
steps:
  - <step>
  - <step>
```

## Field types

`string` · `number` (`min`/`max`) · `boolean` · `enum` (`values: [...]`) ·
`array` (`items: {type: ...}`) · `object` (`fields: {...}`). Add `default:`,
`optional: true`, `desc:`. On the CLI, arrays accept `a,b,c` and objects accept JSON.

## Steps

| Form | Meaning |
|------|---------|
| `- opName` | run a shared op |
| `- { op: opName, as: x, with: { k: v } }` | run an op, bind its result to `vars.x`, pass config |
| `- { custom: name, with: {...} }` | run a custom op (escape hatch for irreducible logic) |
| `- foreach: vars.list.entries` `  as: e` `  do: [ ... ]` | loop; `item` / `e` is the element |
| `- when: "input.n > 5"` `  do: [ ... ]` | run the branch when the condition holds |
| `- { stop: true }` | early-return the whole pipeline |

**Templates.** Inside `with:`, `{{path}}` resolves against `input`, `payload`, `vars`
and (in a loop) `item` — e.g. `{{input.folder}}`, `{{item.id}}`, `{{vars.listing.entries}}`.
A lone `{{path}}` keeps the value's type; inline `{{a}}/{{b}}` interpolates to a string.

**`when` comparisons.** `== != > < >= <=` over literals and dot-paths, plus bare
truthiness and `!path`. That is the whole branching grammar — no arbitrary code runs.

## Ops

Shared verbs (`src/ops.ts`): `fetch`, `upload`, `list`, `walk`, `search`, `me`, `usage`,
`mkdir`, `move`, `copy`, `star`, `restore`, `tag`, `trash`, `unshare`, `set`, `notify`.
Custom ops (`src/custom-ops.ts`): `thumbnail`, `sharelink`, `render`.

Each op declares ordered **providers**; the kernel runs the first whose `supports(host)`
holds. That's how one definition uses native ffmpeg on the CLI and ffmpeg.wasm in a
browser. **Every op a recipe uses must resolve on every host** (`cli`, `daemon`,
`browser`, `extension`) or the parity test fails.

## Example

```yaml
# maturity: live — copy files matching a query into a backup folder
id: backup.snapshot
summary: Copy files matching a query into a backup folder
effects: write
args:
  query: { type: string, desc: which files to snapshot }
options:
  into: { type: string, default: backups }
steps:
  - { op: mkdir, as: dest, with: { path: "{{input.into}}/snapshot" } }
  - { op: search, as: hits, with: { query: "{{input.query}}" } }
  - foreach: vars.hits.entries
    as: e
    do:
      - { op: copy, with: { id: "{{item.id}}", to: "{{input.into}}/snapshot" } }
```
