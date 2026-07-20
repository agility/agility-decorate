import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** analyzeComponentFile reads from disk, so tests write their TSX fixture to a throwaway temp dir. */
export function writeTempComponent(source: string, filename = "Component.tsx"): { filePath: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "agility-decorate-test-"));
	const filePath = join(dir, filename);
	writeFileSync(filePath, source, "utf-8");
	return { filePath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
