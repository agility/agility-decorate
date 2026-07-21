import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
