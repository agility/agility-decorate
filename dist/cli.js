#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { Command } from "commander";
import fg from "fast-glob";
import { analyzeComponentFile, listScopeHasWork } from "./analyze.js";
import { parseRegistry } from "./registry.js";
import { renderCoverageReport, computeTotals, fieldUntaggedPercent } from "./report.js";
import { clearSource, decorateSource } from "./transform.js";
import { verifyDiffDiscipline } from "./verify.js";
import { c } from "./colors.js";
const program = new Command();
program.name("agility-decorate").description("Auto-decorate an Agility CMS Next.js site with data-agility-* Web Studio attributes.");
/** Walks up from the registry file looking for the site's package.json, so reported paths can be relative to it instead of absolute. */
function findProjectRoot(startDir) {
    let dir = startDir;
    while (true) {
        if (existsSync(resolve(dir, "package.json")))
            return dir;
        const parent = dirname(dir);
        if (parent === dir)
            return startDir; // hit filesystem root - give up, fall back to the registry's own directory
        dir = parent;
    }
}
function toDisplayPath(filePath, projectRoot) {
    return relative(projectRoot, filePath) || filePath;
}
function runMap(registryPath) {
    const resolvedRegistryPath = resolve(registryPath);
    const projectRoot = findProjectRoot(dirname(resolvedRegistryPath));
    const entries = parseRegistry(resolvedRegistryPath);
    const analyses = [];
    for (const entry of entries) {
        if (!entry.filePath) {
            analyses.push({
                filePath: entry.importSource,
                moduleName: entry.moduleName,
                bindingPattern: "none",
                componentRoots: [],
                fields: [],
                schemaFieldNames: null,
                parseError: `could not resolve import "${entry.importSource}" to a file on disk`,
            });
            continue;
        }
        const analysis = analyzeComponentFile(entry.filePath, entry.moduleName);
        analysis.filePath = toDisplayPath(entry.filePath, projectRoot);
        analyses.push(analysis);
    }
    return analyses;
}
program
    .command("map")
    .description("Analyze a site's components and report Web Studio decoration coverage, without writing anything.")
    .requiredOption("--registry <path>", "path to the getModule registry file (e.g. components/agility-components/index.ts)")
    .action((opts) => {
    const analyses = runMap(opts.registry);
    console.log(renderCoverageReport(analyses, "dry"));
});
program
    .command("apply")
    .description("Decorate resolvable components/fields with data-agility-* attributes.")
    .requiredOption("--registry <path>", "path to the getModule registry file")
    .option("--write", "write changes to disk (default is dry-run)", false)
    .action((opts) => {
    const registryPath = resolve(opts.registry);
    const projectRoot = findProjectRoot(dirname(registryPath));
    const entries = parseRegistry(registryPath);
    const analyses = [];
    let filesWritten = 0;
    let filesFailedVerification = 0;
    for (const entry of entries) {
        if (!entry.filePath)
            continue;
        const analysis = analyzeComponentFile(entry.filePath, entry.moduleName);
        const displayPath = toDisplayPath(entry.filePath, projectRoot);
        analysis.filePath = displayPath;
        analyses.push(analysis);
        if (analysis.parseError)
            continue;
        const hasWork = analysis.componentRoots.some((r) => !r.alreadyDecorated) ||
            analysis.fields.some((f) => f.status === "placed") ||
            (analysis.listScopes ?? []).some(listScopeHasWork);
        if (!hasWork)
            continue;
        const originalSource = readFileSync(entry.filePath, "utf-8");
        const { source: editedSource } = decorateSource(analysis);
        // A field can be marked "placed" yet still produce no actual edit - e.g. its
        // target already carries a *different* data-agility-field value, so
        // applyFieldPlacements correctly refuses to add a second, conflicting one.
        // Without this check that phantom "placed" would rewrite (and recount as
        // written) an unchanged file on every single run.
        if (!editedSource || editedSource === originalSource)
            continue;
        const verification = verifyDiffDiscipline(originalSource, editedSource);
        if (!verification.ok) {
            filesFailedVerification++;
            console.error(c.red(`✖ ${displayPath}: verification failed${verification.at ? ` at ${verification.at}` : ""}${verification.error ? ` (${verification.error})` : ""} - not writing`));
            continue;
        }
        if (opts.write) {
            writeFileSync(entry.filePath, editedSource, "utf-8");
            filesWritten++;
        }
    }
    console.log(renderCoverageReport(analyses, opts.write ? "write" : "dry"));
    console.log("");
    const untaggedPercent = fieldUntaggedPercent(computeTotals(analyses));
    const untaggedSuffix = untaggedPercent > 0 ? ` ${c.yellow(`${untaggedPercent}% of fields still untagged.`)}` : " All resolvable fields are tagged.";
    if (opts.write) {
        console.log(c.green(`Wrote ${filesWritten} file(s).`) + " Review with `git diff` before committing." + untaggedSuffix);
    }
    else {
        console.log(c.dim(`Dry run - no files written. Re-run with --write to apply. (${filesFailedVerification} file(s) would fail verification.)`) + untaggedSuffix);
    }
    if (filesFailedVerification > 0)
        process.exitCode = 1;
});
program
    .command("check")
    .description("CI mode: exits non-zero if any resolvable component/field is left undecorated (drift check).")
    .requiredOption("--registry <path>", "path to the getModule registry file")
    .action((opts) => {
    const analyses = runMap(opts.registry);
    const totals = computeTotals(analyses);
    console.log(renderCoverageReport(analyses, "dry"));
    if (totals.fieldsPlaced > 0 || totals.componentRootsPlaced > 0) {
        const untaggedPercent = fieldUntaggedPercent(totals);
        console.error(c.red(`\n✖ Drift detected: ${totals.componentRootsPlaced} component root(s) and ${totals.fieldsPlaced} field(s) are undecorated (${untaggedPercent}% of fields untagged). Run \`agility-decorate apply --write\`.`));
        process.exitCode = 1;
    }
    else {
        const untaggedPercent = fieldUntaggedPercent(totals);
        const unresolvedSuffix = untaggedPercent > 0 ? ` (${untaggedPercent}% of fields still unresolved and need manual tagging)` : "";
        console.log(c.green(`\n✔ No drift - everything resolvable is already decorated.${unresolvedSuffix}`));
    }
});
program
    .command("clear")
    .description("Remove all data-agility-* Web Studio attributes from every .ts/.tsx file under a directory.")
    .requiredOption("--dir <path>", "directory to scan for .ts/.tsx files")
    .option("--write", "write changes to disk (default is dry-run)", false)
    .action(async (opts) => {
    const targetDir = resolve(opts.dir);
    const files = await fg("**/*.{tsx,ts}", {
        cwd: targetDir,
        absolute: true,
        ignore: ["**/node_modules/**", "**/dist/**", "**/build/**", "**/.next/**"],
    });
    let filesChanged = 0;
    let attributesRemoved = 0;
    let filesFailedVerification = 0;
    for (const file of files) {
        const displayPath = toDisplayPath(file, targetDir);
        const originalSource = readFileSync(file, "utf-8");
        const { source: editedSource, attributesRemoved: removedHere } = clearSource(originalSource);
        if (removedHere === 0)
            continue;
        const verification = verifyDiffDiscipline(originalSource, editedSource);
        if (!verification.ok) {
            filesFailedVerification++;
            console.error(c.red(`✖ ${displayPath}: verification failed${verification.at ? ` at ${verification.at}` : ""}${verification.error ? ` (${verification.error})` : ""} - not clearing`));
            continue;
        }
        filesChanged++;
        attributesRemoved += removedHere;
        console.log(`${opts.write ? c.green("✔ cleared") : c.dim("would clear")} ${displayPath}: ${removedHere} attribute(s)`);
        if (opts.write) {
            writeFileSync(file, editedSource, "utf-8");
        }
    }
    console.log("");
    if (opts.write) {
        console.log(c.green(`Cleared ${attributesRemoved} attribute(s) across ${filesChanged} file(s).`) + " Review with `git diff` before committing.");
    }
    else {
        console.log(c.dim(`Dry run - no files written. Re-run with --write to apply. (${filesChanged} file(s), ${attributesRemoved} attribute(s) would be cleared; ${filesFailedVerification} file(s) would fail verification.)`));
    }
    if (filesFailedVerification > 0)
        process.exitCode = 1;
});
await program.parseAsync();
//# sourceMappingURL=cli.js.map