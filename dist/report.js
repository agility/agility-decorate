import { c } from "./colors.js";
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
            else
                totals.fieldsUnresolved++;
        }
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
export function renderCoverageReport(analyses, mode = "dry") {
    const totals = computeTotals(analyses);
    const lines = [];
    const rootsVerb = mode === "write" ? "newly decorated" : "decoratable";
    const fieldsVerb = mode === "write" ? "newly placed" : "decoratable";
    const fieldsHeader = mode === "write" ? "Newly decorated fields" : "Decoratable fields found";
    lines.push(c.bold(c.cyan("Agility Web Studio decoration coverage")));
    lines.push("");
    lines.push(`- Components analyzed: ${totals.componentsAnalyzed}`);
    lines.push(`- Component roots ${rootsVerb}: ${c.green(String(totals.componentRootsPlaced))}`);
    lines.push(`- Component roots already decorated: ${c.gray(String(totals.componentRootsAlreadyDecorated))}`);
    lines.push(`- Field coverage: ${c.bold(`${fieldCoveragePercent(totals)}%`)} (${c.green(`${totals.fieldsPlaced} ${fieldsVerb}`)} + ${c.gray(`${totals.fieldsAlreadyDecorated} already decorated`)} / ${totals.fieldsPlaced + totals.fieldsAlreadyDecorated + totals.fieldsUnresolved} total field usages found)`);
    if (totals.fieldsUnknownName > 0) {
        lines.push(c.yellow(`- ⚠ ${totals.fieldsUnknownName} placed field(s) had a name not found in any local interface - double-check these`));
    }
    if (totals.componentsWithParseError > 0) {
        lines.push(c.yellow(`- ⚠ ${totals.componentsWithParseError} file(s) could not be analyzed - see below`));
    }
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
        if (placed.length === 0 && already.length === 0 && unresolved.length === 0 && analysis.componentRoots.length === 0) {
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
        lines.push("");
    }
    return lines.join("\n");
}
//# sourceMappingURL=report.js.map