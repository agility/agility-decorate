// Dev-only utility: strips all data-agility-* JSX attributes from a directory of
// component files, in place. Used to turn a hand-decorated reference site into an
// "undecorated" fixture for testing agility-decorate against known ground truth.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import fg from "fast-glob";

import { clearSource } from "../src/transform.js";

const targetDir = process.argv[2];
if (!targetDir) {
	console.error("usage: tsx scripts/strip-fixture.ts <dir>");
	process.exit(1);
}

const files = await fg("**/*.{tsx,ts}", { cwd: resolve(targetDir), absolute: true });
let totalStripped = 0;

for (const file of files) {
	const original = readFileSync(file, "utf-8");
	const { source, attributesRemoved } = clearSource(original);

	if (attributesRemoved > 0) {
		writeFileSync(file, source, "utf-8");
		console.log(`${file}: stripped ${attributesRemoved} attribute(s)`);
		totalStripped += attributesRemoved;
	}
}

console.log(`\nTotal stripped: ${totalStripped}`);
