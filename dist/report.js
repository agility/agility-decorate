import { c } from "./colors.js";
function foldListScopeTotals(totals, scope) {
    for (const root of scope.componentRoots) {
        if (root.alreadyDecorated)
            totals.componentRootsAlreadyDecorated++;
        else
            totals.componentRootsPlaced++;
    }
    for (const field of scope.fields) {
        if (field.status === "placed") {
            totals.fieldsPlaced++;
            if (!field.knownField)
                totals.fieldsUnknownName++;
        }
        else if (field.status === "already-decorated")
            totals.fieldsAlreadyDecorated++;
        else if (field.status === "not-decoratable")
            totals.fieldsNotDecoratable++;
        else
            totals.fieldsUnresolved++;
    }
    for (const nested of scope.nestedLists)
        foldListScopeTotals(totals, nested);
}
export function computeTotals(analyses) {
    const totals = {
        componentsAnalyzed: analyses.length,
        componentsWithParseError: 0,
        componentRootsPlaced: 0,
        componentRootsAlreadyDecorated: 0,
        fieldsPlaced: 0,
        fieldsAlreadyDecorated: 0,
        fieldsUnresolved: 0,
        fieldsUnknownName: 0,
        fieldsNotDecoratable: 0,
    };
    for (const analysis of analyses) {
        if (analysis.parseError)
            totals.componentsWithParseError++;
        for (const root of analysis.componentRoots) {
            if (root.alreadyDecorated)
                totals.componentRootsAlreadyDecorated++;
            else
                totals.componentRootsPlaced++;
        }
        for (const field of analysis.fields) {
            if (field.status === "placed") {
                totals.fieldsPlaced++;
                if (!field.knownField)
                    totals.fieldsUnknownName++;
            }
            else if (field.status === "already-decorated")
                totals.fieldsAlreadyDecorated++;
            else if (field.status === "not-decoratable")
                totals.fieldsNotDecoratable++;
            else
                totals.fieldsUnresolved++;
        }
        for (const scope of analysis.listScopes ?? [])
            foldListScopeTotals(totals, scope);
    }
    return totals;
}
export function fieldCoveragePercent(totals) {
    const decorated = totals.fieldsPlaced + totals.fieldsAlreadyDecorated;
    const total = decorated + totals.fieldsUnresolved;
    if (total === 0)
        return 100;
    return Math.round((decorated / total) * 1000) / 10;
}
/** The complement of `fieldCoveragePercent` - how much is left untagged, for callers that want to headline the remaining work rather than the progress made. */
export function fieldUntaggedPercent(totals) {
    return Math.round((100 - fieldCoveragePercent(totals)) * 10) / 10;
}
/** Renders a list scope as its own indented sub-section, recursing into any nested lists, so a list item's fields are never visually conflated with the enclosing component's own fields. */
function renderListScope(scope, rel, mode, lines, depth) {
    const indent = "  ".repeat(depth);
    const placed = scope.fields.filter((f) => f.status === "placed");
    const already = scope.fields.filter((f) => f.status === "already-decorated");
    const unresolved = scope.fields.filter((f) => f.status === "unresolved");
    const notDecoratable = scope.fields.filter((f) => f.status === "not-decoratable");
    const rootsVerb = mode === "write" ? "newly decorated" : "decoratable";
    const fieldsHeader = mode === "write" ? "Newly decorated fields" : "Decoratable fields found";
    const rootsPlaced = scope.componentRoots.filter((r) => !r.alreadyDecorated).length;
    const rootsAlreadyDecorated = scope.componentRoots.length - rootsPlaced;
    lines.push(c.dim(`${indent}List items: ${scope.label}`));
    lines.push(c.dim(`${indent}  Component root ${rootsVerb}: ${rootsPlaced}, already decorated: ${rootsAlreadyDecorated}`));
    if (placed.length > 0) {
        lines.push(c.green(`${indent}  ✔ ${fieldsHeader}:`));
        for (const f of placed) {
            const suffix = `${f.isHtml ? " (html)" : ""}${f.knownField ? "" : c.yellow(" ⚠ not found in local interface")}`;
            lines.push(c.green(`${indent}     - \`${f.fieldName}\`${suffix}`));
        }
    }
    if (already.length > 0) {
        lines.push(c.gray(`${indent}  = Already decorated:`));
        for (const f of already)
            lines.push(c.gray(`${indent}     - \`${f.fieldName}\``));
    }
    if (unresolved.length > 0) {
        lines.push(c.yellow(`${indent}  ✖ Unresolved (needs a manual \`data-agility-field\` attribute):`));
        for (const f of unresolved) {
            const loc = f.usages[0] ? `${rel}:${f.usages[0].line}` : rel;
            lines.push(c.yellow(`${indent}     - \`${f.fieldName}\` — ${f.reason ?? "could not determine a single render location"} `) + c.gray(`(${loc})`));
        }
    }
    if (notDecoratable.length > 0) {
        lines.push(c.dim(`${indent}  ℹ Not directly rendered:`));
        for (const f of notDecoratable)
            lines.push(c.dim(`${indent}     - \`${f.fieldName}\` — ${f.reason}`));
    }
    for (const nested of scope.nestedLists)
        renderListScope(nested, rel, mode, lines, depth + 1);
}
export function renderCoverageReport(analyses, mode = "dry") {
    const totals = computeTotals(analyses);
    const lines = [];
    const rootsVerb = mode === "write" ? "newly decorated" : "decoratable";
    const fieldsVerb = mode === "write" ? "newly placed" : "decoratable";
    const fieldsHeader = mode === "write" ? "Newly decorated fields" : "Decoratable fields found";
    lines.push(c.bold(c.cyan("Agility Web Studio Decoration Report")));
    lines.push(c.dim(mode === "write" ? "Applying data-agility-* attributes..." : "Scanning for data-agility-* attributes..."));
    lines.push("");
    for (const analysis of analyses) {
        const rel = analysis.filePath;
        if (analysis.parseError) {
            lines.push(c.bold(`## ${rel}`));
            lines.push(c.red(`✖ ${analysis.parseError}`));
            lines.push("");
            continue;
        }
        const placed = analysis.fields.filter((f) => f.status === "placed");
        const already = analysis.fields.filter((f) => f.status === "already-decorated");
        const unresolved = analysis.fields.filter((f) => f.status === "unresolved");
        const notDecoratable = analysis.fields.filter((f) => f.status === "not-decoratable");
        const listScopes = analysis.listScopes ?? [];
        if (placed.length === 0 &&
            already.length === 0 &&
            unresolved.length === 0 &&
            notDecoratable.length === 0 &&
            analysis.componentRoots.length === 0 &&
            listScopes.length === 0) {
            continue; // nothing relevant to report (e.g. a component with no module fields at all)
        }
        lines.push(c.bold(c.cyan(`## ${rel}${analysis.moduleName ? ` (${analysis.moduleName})` : ""}`)));
        lines.push(c.dim(`Binding pattern: \`${analysis.bindingPattern}\``));
        lines.push("");
        if (placed.length > 0) {
            lines.push(c.green(`✔ ${fieldsHeader}:`));
            for (const f of placed) {
                const suffix = `${f.isHtml ? " (html)" : ""}${f.knownField ? "" : c.yellow(" ⚠ not found in local interface")}`;
                lines.push(c.green(`   - \`${f.fieldName}\`${suffix}`));
            }
        }
        if (already.length > 0) {
            lines.push(c.gray("= Already decorated:"));
            for (const f of already)
                lines.push(c.gray(`   - \`${f.fieldName}\``));
        }
        if (unresolved.length > 0) {
            lines.push(c.yellow("✖ Unresolved (needs a manual `data-agility-field` attribute):"));
            for (const f of unresolved) {
                const loc = f.usages[0] ? `${rel}:${f.usages[0].line}` : rel;
                lines.push(c.yellow(`   - \`${f.fieldName}\` — ${f.reason ?? "could not determine a single render location"} `) + c.gray(`(${loc})`));
            }
        }
        if (notDecoratable.length > 0) {
            lines.push(c.dim("ℹ Not directly rendered:"));
            for (const f of notDecoratable)
                lines.push(c.dim(`   - \`${f.fieldName}\` — ${f.reason}`));
        }
        for (const scope of listScopes)
            renderListScope(scope, rel, mode, lines, 0);
        lines.push("");
    }
    lines.push(c.bold(c.cyan("## Decoration coverage report ##")));
    lines.push(`- Components analyzed: ${totals.componentsAnalyzed}`);
    lines.push(`- Component roots ${rootsVerb}: ${c.green(String(totals.componentRootsPlaced))}`);
    lines.push(`- Component roots already decorated: ${c.gray(String(totals.componentRootsAlreadyDecorated))}`);
    lines.push(`- Field coverage: ${c.bold(`${fieldCoveragePercent(totals)}%`)} (${c.green(`${totals.fieldsPlaced} ${fieldsVerb}`)} + ${c.gray(`${totals.fieldsAlreadyDecorated} already decorated`)} / ${totals.fieldsPlaced + totals.fieldsAlreadyDecorated + totals.fieldsUnresolved} total field usages found)`);
    if (totals.fieldsUnknownName > 0) {
        lines.push(c.yellow(`- ⚠ ${totals.fieldsUnknownName} placed field(s) had a name not found in any local interface - double-check these`));
    }
    if (totals.fieldsNotDecoratable > 0) {
        lines.push(c.dim(`- ℹ ${totals.fieldsNotDecoratable} field(s) have no direct rendering (reference/config values, guard-only style or logic toggles, ...) - excluded from coverage`));
    }
    if (totals.componentsWithParseError > 0) {
        lines.push(c.yellow(`- ⚠ ${totals.componentsWithParseError} file(s) could not be analyzed - see above`));
    }
    return lines.join("\n");
}
//# sourceMappingURL=report.js.map
