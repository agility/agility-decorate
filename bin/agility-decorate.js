#!/usr/bin/env node
// Dev entrypoint: runs the TypeScript CLI directly via tsx so the tool works
// without a build step. `npm run build` + pointing this at dist/cli.js is the
// production path once the tool stabilizes.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(__dirname, "../src/cli.ts");

const child = spawn("npx", ["tsx", cliPath, ...process.argv.slice(2)], {
	stdio: "inherit",
	cwd: process.cwd(),
});

child.on("exit", (code) => process.exit(code ?? 0));
