import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseRegistry } from "../src/registry.js";

let dir: string | null = null;
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = null;
});

function writeRegistry(files: Record<string, string>): string {
	dir = mkdtempSync(join(tmpdir(), "agility-decorate-registry-test-"));
	for (const [name, contents] of Object.entries(files)) {
		writeFileSync(join(dir, name), contents, "utf-8");
	}
	return join(dir, "index.ts");
}

describe("parseRegistry", () => {
	it("resolves relative imports regardless of the registry array's variable name", () => {
		const registryPath = writeRegistry({
			"Heading.tsx": `const Heading = () => <h1>hi</h1>\nexport default Heading\n`,
			"index.ts": `
				import Heading from "./Heading"
				const someOtherName = [{ name: "Heading", module: Heading }]
				export const getModule = (n: string) => someOtherName.find((m) => m.name === n)?.module
			`,
		});

		const entries = parseRegistry(registryPath);
		expect(entries).toHaveLength(1);
		expect(entries[0].moduleName).toBe("Heading");
		expect(entries[0].filePath).toMatch(/Heading\.tsx$/);
	});

	it("leaves non-relative (absolute-style) imports unresolved rather than guessing", () => {
		const registryPath = writeRegistry({
			"index.ts": `
				import { Thing } from "components/Thing"
				const allModules = [{ name: "Thing", module: Thing }]
			`,
		});

		const entries = parseRegistry(registryPath);
		expect(entries).toHaveLength(1);
		expect(entries[0].filePath).toBeNull();
		expect(entries[0].importSource).toBe("components/Thing");
	});

	it("dedupes the same (name, local import) pair if it appears twice", () => {
		const registryPath = writeRegistry({
			"Heading.tsx": `const Heading = () => <h1>hi</h1>\nexport default Heading\n`,
			"index.ts": `
				import Heading from "./Heading"
				const allModules = [
					{ name: "Heading", module: Heading },
					{ name: "Heading", module: Heading },
				]
			`,
		});

		expect(parseRegistry(registryPath)).toHaveLength(1);
	});
});
