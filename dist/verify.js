import { j } from "./parser.js";
const IGNORED_KEYS = new Set(["loc", "start", "end", "range", "leadingComments", "trailingComments", "innerComments", "comments", "tokens", "extra"]);
function isAgilityAttribute(attr) {
    const name = attr?.name?.name;
    return attr?.type === "JSXAttribute" && typeof name === "string" && name.startsWith("data-agility-");
}
function stripAgilityAttributes(attributes) {
    return (attributes ?? []).filter((a) => !isAgilityAttribute(a));
}
function isWhitespaceOnlyJsxText(node) {
    return node?.type === "JSXText" && typeof node.value === "string" && node.value.trim() === "";
}
/** Drops pure-whitespace JSXText nodes (indentation) - recast reprints these when a
 *  sibling attribute list changes shape, which is cosmetic, not a content change. */
function significantChildren(children) {
    return (children ?? []).filter((c) => !isWhitespaceOnlyJsxText(c));
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function structuralEqual(a, b, path) {
    if (a === b)
        return { equal: true };
    if (typeof a !== typeof b)
        return { equal: false, at: path };
    if (a === null || b === null)
        return a === b ? { equal: true } : { equal: false, at: path };
    if (typeof a !== "object")
        return a === b ? { equal: true } : { equal: false, at: path };
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b))
            return { equal: false, at: path };
        if (a.length !== b.length)
            return { equal: false, at: `${path}.length (${a.length} vs ${b.length})` };
        for (let i = 0; i < a.length; i++) {
            const res = structuralEqual(a[i], b[i], `${path}[${i}]`);
            if (!res.equal)
                return res;
        }
        return { equal: true };
    }
    if (a.type === "JSXOpeningElement" || b.type === "JSXOpeningElement") {
        const keysA = Object.keys(a).filter((k) => !IGNORED_KEYS.has(k) && k !== "attributes");
        const keysB = new Set(Object.keys(b).filter((k) => !IGNORED_KEYS.has(k) && k !== "attributes"));
        for (const key of keysA) {
            if (!keysB.has(key))
                return { equal: false, at: `${path}.${key}` };
            const res = structuralEqual(a[key], b[key], `${path}.${key}`);
            if (!res.equal)
                return res;
        }
        return structuralEqual(stripAgilityAttributes(a.attributes), stripAgilityAttributes(b.attributes), `${path}.attributes`);
    }
    const keysA = Object.keys(a).filter((k) => !IGNORED_KEYS.has(k));
    const keysB = new Set(Object.keys(b).filter((k) => !IGNORED_KEYS.has(k)));
    for (const key of keysA) {
        if (!keysB.has(key))
            return { equal: false, at: `${path}.${key}` };
        if (key === "children" && Array.isArray(a[key]) && Array.isArray(b[key])) {
            const res = structuralEqual(significantChildren(a[key]), significantChildren(b[key]), `${path}.children`);
            if (!res.equal)
                return res;
            continue;
        }
        const res = structuralEqual(a[key], b[key], `${path}.${key}`);
        if (!res.equal)
            return res;
    }
    return { equal: true };
}
/**
 * Confirms that `editedSource` differs from `originalSource` ONLY by the addition of
 * data-agility-* JSX attributes - no reformatting, refactors, or logic changes snuck in.
 * This is what makes it safe to trust a nondeterministic transform's output (see the
 * agent-transform design discussion this tool grew out of).
 */
export function verifyDiffDiscipline(originalSource, editedSource) {
    let originalProgram;
    let editedProgram;
    try {
        originalProgram = j(originalSource).get().node.program;
    }
    catch (err) {
        return { ok: false, error: `original source failed to parse: ${err.message}` };
    }
    try {
        editedProgram = j(editedSource).get().node.program;
    }
    catch (err) {
        return { ok: false, error: `edited source failed to parse: ${err.message}` };
    }
    const result = structuralEqual(originalProgram, editedProgram, "program");
    return { ok: result.equal, at: result.at };
}
//# sourceMappingURL=verify.js.map