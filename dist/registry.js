import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { j } from "./parser.js";
const RESOLVABLE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
function resolveImportPath(importSource, fromDir) {
    if (!importSource.startsWith("."))
        return null; // external package, not a local component
    const base = resolve(fromDir, importSource);
    for (const ext of RESOLVABLE_EXTENSIONS) {
        if (existsSync(base + ext))
            return base + ext;
    }
    for (const ext of RESOLVABLE_EXTENSIONS) {
        const indexPath = resolve(base, `index${ext}`);
        if (existsSync(indexPath))
            return indexPath;
    }
    if (existsSync(base) && !base.match(/\.[a-z]+$/i))
        return base;
    return null;
}
/**
 * Parses an Agility `getModule` registry file (the file passed to ContentZone's
 * `getModule` prop) and resolves each registered module name to its component file.
 *
 * Structural match, not name-bound: finds any array of object literals shaped like
 * `{ name: "X", module: Y }` so it isn't tied to the `allModules` identifier the
 * starters happen to use.
 */
export function parseRegistry(registryFilePath) {
    const source = readFileSync(registryFilePath, "utf-8");
    const root = j(source);
    const fromDir = dirname(registryFilePath);
    const importSourceByLocalName = new Map();
    root.find(j.ImportDeclaration).forEach((path) => {
        const source = path.node.source.value;
        for (const spec of path.node.specifiers ?? []) {
            if (spec.type === "ImportDefaultSpecifier" || spec.type === "ImportSpecifier") {
                if (spec.local)
                    importSourceByLocalName.set(spec.local.name, source);
            }
        }
    });
    const entries = [];
    const seen = new Set();
    root.find(j.ObjectExpression).forEach((path) => {
        let moduleName = null;
        let localName = null;
        for (const prop of path.node.properties) {
            if (prop.type !== "ObjectProperty" && prop.type !== "Property")
                continue;
            const key = prop.key;
            const keyName = key.type === "Identifier" ? key.name : key.type === "StringLiteral" ? key.value : null;
            if (keyName === "name" && prop.value.type === "StringLiteral") {
                moduleName = prop.value.value;
            }
            if (keyName === "module" && prop.value.type === "Identifier") {
                localName = prop.value.name;
            }
        }
        if (moduleName && localName) {
            const dedupeKey = `${moduleName}::${localName}`;
            if (seen.has(dedupeKey))
                return;
            seen.add(dedupeKey);
            const importSource = importSourceByLocalName.get(localName) ?? "";
            const filePath = importSource ? resolveImportPath(importSource, fromDir) : null;
            entries.push({ moduleName, filePath, importSource });
        }
    });
    return entries;
}
//# sourceMappingURL=registry.js.map