# agility-decorate

Automatically decorate an Agility CMS Next.js site with the `data-agility-*`
attributes the [Web Studio SDK](https://github.com/agility/web-studio-sdk) uses
for visual editing (component/field outlines, click-to-edit, live preview),
without hand-writing them.

Web Studio's live-editing experience depends on components carrying
`data-agility-component` / `data-agility-field` attributes. Today that means a
developer manually adds them to every field in every component. This tool
statically analyzes a site's component source, figures out which JSX element
renders which CMS field, and writes the attributes in for you.

It's a pure static analyzer - no LLM calls, no network access, no telemetry.
Everything it decides comes from parsing your own source with
[jscodeshift](https://github.com/facebook/jscodeshift)/recast, and every write
is checked by a verifier before it lands (see [How it works](#how-it-works)).

## Install

As a global command (`ag-decor`), installed straight from GitHub - no npm
registry publish required:

```bash
npm install -g github:agility/agility-decorate
```

Or, once published to the npm registry:

```bash
npm install -g @agility/decorate
```

Either way, `npm install` triggers a build (`prepare` script) that compiles the
TypeScript to `dist/` and wires up the `ag-decor` binary.

To work on the tool itself instead of just using it:

```bash
git clone https://github.com/agility/agility-decorate.git
cd agility-decorate
npm install
npx tsx src/cli.ts <command>   # runs the CLI straight from source, no build needed
```

## Usage

Every command takes `--registry`, pointing at the file passed to
`ContentZone`'s `getModule` prop (e.g. `components/agility-components/index.ts`).
That's how the tool discovers which component maps to which file.

```bash
# Read-only survey: what's decoratable, what's already decorated, what's ambiguous.
ag-decor map --registry /path/to/site/components/agility-components/index.ts

# Dry run: does everything `apply --write` would, including generating and
# verifying the decorated source, but doesn't touch disk.
ag-decor apply --registry /path/to/site/components/agility-components/index.ts

# Actually write the attributes.
ag-decor apply --registry /path/to/site/components/agility-components/index.ts --write

# CI gate: exits non-zero if anything resolvable is left undecorated.
ag-decor check --registry /path/to/site/components/agility-components/index.ts
```

Always review with `git diff` after `--write` before committing, on a clean
working tree so you have an easy way back out.

### Reading the report

Each component gets a **binding pattern** - which content-fetching convention
the analyzer recognized:

- `unloaded-getContentItem` - `const {fields, contentID} = await getContentItem({contentID: module.contentid, ...})`, or the same destructure done later from an intermediate variable (e.g. behind an `if (!result) return null` guard)
- `loaded-module` - fields already resolved directly on the `module` prop
- `dynamicPageItem` - the component receives `dynamicPageItem` instead of `module` (dynamic page templates)
- `none` - no recognized pattern; nothing gets tracked for this file

Each field is one of:

- **placed / decoratable** - resolved to exactly one render location
- **already decorated** - a `data-agility-field` for it already exists somewhere in the file; left untouched
- **unresolved** - couldn't confidently place it (used only in a guard, forwarded through a helper function, its target element already carries a *different* `data-agility-field` value - usually a copy-paste mistake elsewhere in the file, etc.), reported with a specific reason and file:line
- **not-decoratable** - a reference/config value with no rendering of its own (a `getContentList` `referenceName` or a `getContentItem` `contentID` used to fetch *other* content) - reported separately from unresolved and excluded from the coverage percentage, since there's nothing to place

Unresolved fields are the honest residue - the tool will never guess a
placement it isn't sure about.

A component that expands a content list into rendered items -
`getContentList(...).items.map((item) => ...)` - gets a separate **List
items** section per detected list, so an item's own fields (`item.fields.x`,
directly or via `.items.map(...)` on an intermediate variable) are decorated
independently of the component's own fields, even if they share a name. A
list item can itself contain another list; nesting is handled recursively.

A list item's root is tagged with `data-agility-nested-listitem` (the item's
own contentID, e.g. `item.contentID`) - **not** `data-agility-component`. A
list item is never its own page module (it has no per-instance container of
its own), so tagging it with a plain `data-agility-component` routes Web
Studio's click-to-edit through a route that only resolves a single item and
silently opens a blank "new content item" screen instead of the clicked item.
If a list item already carries a stale `data-agility-component` from an
older decoration pass, it's replaced with `data-agility-nested-listitem`
rather than left alongside it.

## How it works

1. **Registry parsing** - resolves each registered module name to its component file.
2. **Binding analysis** - detects which local variables refer to the module's
   fields object vs. its contentID, for each of the three patterns above.
   Fields destructured individually out of the fields object in a later
   statement (`const {title} = fields`) are tracked too, not just `fields.title`.
3. **Usage classification** - finds every reference to a tracked field and
   classifies it as directly rendered, a truthiness guard (`field && ...`,
   ignored), or indirect (passed as an argument to some other function,
   unresolved). A field rendered in multiple mutually-exclusive branches (e.g.
   a ternary) gets each branch's own element tagged; otherwise it gets its
   lowest common ancestor element as the target, unless that ancestor also
   wraps another field's rendered content, in which case it's left unresolved
   rather than risk one field's edits clobbering another's.
4. **List scopes** - `getContentList(...).items.map((item) => ...)` loops are
   detected separately: each iteration gets its own `fields`/`contentID`
   scope (`item.fields.x` / `item.contentID`), analyzed and decorated with
   the same usage-classification and verification logic as the top-level
   component, but never merged with it - a shared field name never gets
   conflated across scopes. Nested lists (a list item that itself maps over
   another list) recurse the same way.
5. **Verification** - before any file is written, the edited AST is diffed
   against the original with everything except `data-agility-*` attributes
   stripped from both sides; if anything else changed, the write is aborted
   for that file. This is what makes the tool safe to trust on nondeterministic
   or unfamiliar code.

## Known limitations

- **Absolute-style imports aren't resolved.** If your registry imports a
  component via a `tsconfig` path alias (`import { Foo } from "components/Foo"`
  rather than `"./Foo"`), that module is reported as unresolved rather than
  silently skipped.
- **Cosmetic reformatting.** When recast has to reprint a tag whose attribute
  list changed shape, it uses its own default print style for that tag rather
  than matching the surrounding file's indentation. Content is unaffected
  (the verifier guarantees that) - it's a `prettier --write` away from clean.
- **One registry per run.** Sites with more than one module registry need one
  invocation per registry.
- **List items need a plain identifier callback param.** `.map((item) => ...)`
  is recognized; `.map(({fields, contentID}) => ...)` (destructured directly in
  the parameter) is not yet.
- **A list item's fields aren't cross-checked against its own interface.**
  Unlike the top-level component, "known field" validation for list items
  reuses the whole file's merged interface/type names rather than resolving
  the item's own generic type (e.g. the `Block` in `ContentItem<Block>`).

## Development

```bash
npm test        # vitest
npm run typecheck
npm run build   # compiles src/ to dist/
```

`dist/` is committed, not built on install - `npm install -g github:...` doesn't
reliably install devDependencies before running lifecycle scripts, so a
build-on-install step can't be trusted for a global git install. **After
changing anything in `src/`, run `npm run build` and commit the updated
`dist/` before pushing.**

## Deployment

Releases are published to npm automatically via GitHub Actions
(`.github/workflows/npm-publish.yml`) whenever a `v*` tag is pushed.

**Steps:**

1. Bump `version` in `package.json`, commit it, and merge to `main`.
2. Tag that commit and push the tag:

   ```bash
   git checkout main && git pull
   git tag v0.1.0
   git push origin v0.1.0
   ```

The workflow verifies the tag matches `package.json`'s version, builds
(`npm run build`), and runs `npm publish --access public`. A version with a
prerelease suffix (e.g. `0.1.0-beta.5`) publishes under that npm dist-tag
instead of `latest`.

> **Auth:** publishing uses npm's [Trusted Publishing](https://docs.npmjs.com/trusted-publishers)
> (OIDC) - there's no `NPM_TOKEN` secret to manage. Configure a Trusted
> Publisher on npmjs.com for `@agility/decorate` pointing at this repo and
> `.github/workflows/npm-publish.yml`.
