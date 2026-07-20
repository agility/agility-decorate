// Dev-only utility: strips all data-agility-* JSX attributes from a directory of
// component files, in place. Used to turn a hand-decorated reference site into an
// "undecorated" fixture for testing agility-decorate against known ground truth.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import fg from "fast-glob";

import { j } from "../src/parser.js";

const targetDir = process.argv[2];
if (!targetDir) {
	console.error("usage: tsx scripts/strip-fixture.ts <dir>");
	process.exit(1);
}

const files = await fg("**/*.{tsx,ts}", { cwd: resolve(targetDir), absolute: true });
let totalStripped = 0;

for (const file of files) {
	const source = readFileSync(file, "utf-8");
	const root = j(source);
	let stripped = 0;

	root.find(j.JSXOpeningElement).forEach((path) => {
		const attributes = path.node.attributes ?? [];
		const before = attributes.length;
		path.node.attributes = attributes.filter((a: any) => {
			const name = a.name?.name;
			return !(a.type === "JSXAttribute" && typeof name === "string" && name.startsWith("data-agility-"));
		});
		stripped += before - path.node.attributes.length;
	});

	if (stripped > 0) {
		writeFileSync(file, root.toSource(), "utf-8");
		console.log(`${file}: stripped ${stripped} attribute(s)`);
		totalStripped += stripped;
	}
}

console.log(`\nTotal stripped: ${totalStripped}`);
