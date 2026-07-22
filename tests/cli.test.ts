import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tsxPath = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
});

function runApply(registryPath: string): string {
	return execFileSync(tsxPath, [cliPath, "apply", "--registry", registryPath, "--write"], { encoding: "utf-8" });
}

function runClear(dir: string, opts: { write: boolean } = { write: false }): string {
	const args = [cliPath, "clear", "--dir", dir];
	if (opts.write) args.push("--write");
	return execFileSync(tsxPath, args, { encoding: "utf-8" });
}

function writeFixtureSite(componentSource: string): { registryPath: string; componentPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "agility-decorate-cli-test-"));
	cleanup = () => rmSync(dir, { recursive: true, force: true });

	const componentsDir = join(dir, "components", "agility-components");
	mkdirSync(componentsDir, { recursive: true });

	const registryPath = join(componentsDir, "index.ts");
	writeFileSync(
		registryPath,
		`
			import X from "./X"
			export const allModules = [{ name: "X", module: X }]
		`,
		"utf-8",
	);

	const componentPath = join(componentsDir, "X.tsx");
	writeFileSync(componentPath, componentSource, "utf-8");

	return { registryPath, componentPath };
}

function writeFixtureDir(files: Record<string, string>): { dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "agility-decorate-cli-clear-test-"));
	cleanup = () => rmSync(dir, { recursive: true, force: true });

	for (const [relativePath, contents] of Object.entries(files)) {
		const filePath = join(dir, relativePath);
		mkdirSync(join(filePath, ".."), { recursive: true });
		writeFileSync(filePath, contents, "utf-8");
	}

	return { dir };
}

describe("apply --write idempotency", () => {
	it("reports zero files written on a second run once everything is decorated", () => {
		const { registryPath } = writeFixtureSite(`
			import { getContentItem } from "lib/cms/getContentItem"
			const X = async ({ module }) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div id={\`\${contentID}\`}><h1>{fields.title}</h1></div>
			}
			export default X
		`);

		const first = runApply(registryPath);
		expect(first).toMatch(/Wrote 1 file\(s\)/);

		const second = runApply(registryPath);
		expect(second).toMatch(/Wrote 0 file\(s\)/);
	});

	it("does not report a file as written when its only 'placed' field is a phantom caused by a conflicting existing attribute", () => {
		// Regression test for the exact real-world bug this covers: a field whose target
		// already carries a *different* data-agility-field value used to be marked "placed"
		// forever (since fieldAlreadyDecorated only matches by exact value), causing
		// applyFieldPlacements to silently no-op the edit while the CLI still wrote the
		// (unchanged) file and reported it as newly decorated, on every single run.
		const { registryPath } = writeFixtureSite(`
			import { getContentItem } from "lib/cms/getContentItem"
			const X = async ({ module }) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`} data-agility-component={contentID}>
						<img src={fields.featuredImage.url} data-agility-field="splashImage" />
					</div>
				)
			}
			export default X
		`);

		const first = runApply(registryPath);
		expect(first).toMatch(/Wrote 0 file\(s\)/);
		expect(first).toMatch(/already carries data-agility-field="splashImage"/);

		const second = runApply(registryPath);
		expect(second).toMatch(/Wrote 0 file\(s\)/);
	});
});

describe("clear", () => {
	function decoratedComponent() {
		return `
			const X = () => (
				<div className="wrapper" data-agility-component={contentID}>
					<h1 data-agility-field="title">{fields.title}</h1>
					<div data-agility-field="body" data-agility-html dangerouslySetInnerHTML={renderHTML(fields.body)} />
				</div>
			)
			export default X
		`;
	}

	it("dry-run reports what would be cleared without writing", () => {
		const { dir } = writeFixtureDir({ "X.tsx": decoratedComponent() });

		const output = runClear(dir);

		expect(output).toMatch(/Dry run - no files written/);
		expect(output).toMatch(/would clear/);
		expect(readFileSync(join(dir, "X.tsx"), "utf-8")).toContain("data-agility-component");
	});

	it("--write removes all data-agility-* attributes but leaves other attributes intact", () => {
		const { dir } = writeFixtureDir({ "X.tsx": decoratedComponent() });

		const output = runClear(dir, { write: true });
		expect(output).toMatch(/Cleared 4 attribute\(s\) across 1 file\(s\)/);

		const cleared = readFileSync(join(dir, "X.tsx"), "utf-8");
		expect(cleared).not.toContain("data-agility-component");
		expect(cleared).not.toContain("data-agility-field");
		expect(cleared).not.toContain("data-agility-html");
		expect(cleared).toContain('className="wrapper"');
	});

	it("is idempotent - a second --write run finds nothing left to clear", () => {
		const { dir } = writeFixtureDir({ "X.tsx": decoratedComponent() });

		runClear(dir, { write: true });
		const second = runClear(dir, { write: true });

		expect(second).toMatch(/Cleared 0 attribute\(s\) across 0 file\(s\)/);
	});

	it("recurses into subdirectories and skips node_modules", () => {
		const { dir } = writeFixtureDir({
			"components/Nested.tsx": decoratedComponent(),
			"node_modules/some-dep/Ignored.tsx": decoratedComponent(),
		});

		const output = runClear(dir, { write: true });

		expect(output).toMatch(/Cleared 4 attribute\(s\) across 1 file\(s\)/);
		expect(readFileSync(join(dir, "components/Nested.tsx"), "utf-8")).not.toContain("data-agility-component");
		expect(readFileSync(join(dir, "node_modules/some-dep/Ignored.tsx"), "utf-8")).toContain("data-agility-component");
	});
});
