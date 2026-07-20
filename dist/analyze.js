import { readFileSync } from "node:fs";
import { j } from "./parser.js";
/**
 * Helper functions that consume a field value but still render it directly - walking
 * through their call should not count as "indirect". Matches by name prefix rather than
 * an exact allowlist so site-local wrappers (`renderHTMLCustom`, `renderRichText`, ...)
 * around the SDK's own `renderHTML` are recognized too, not just the literal SDK name.
 */
function isRenderPassthroughName(name) {
    return /^render/i.test(name);
}
function importedLocalNames(root, matchSource, matchImported) {
    const names = new Set();
    root.find(j.ImportDeclaration).forEach((path) => {
        const source = path.node.source.value;
        if (!matchSource(source))
            return;
        for (const spec of path.node.specifiers ?? []) {
            if (spec.type === "ImportSpecifier" && spec.local) {
                if (!matchImported || matchImported(spec.imported.name)) {
                    names.add(spec.local.name);
                }
            }
            else if (spec.type === "ImportDefaultSpecifier" && spec.local && !matchImported) {
                names.add(spec.local.name);
            }
        }
    });
    return names;
}
/**
 * Whether `path` is nested inside `ancestorNode`. Used everywhere below instead of
 * re-wrapping a sub-node in its own `j(node)` collection: doing that creates a second,
 * disconnected NodePath tree over the same node references, which breaks recast's
 * ability to minimally patch the file - mutations made through it cause recast to
 * fully reprint the enclosing nodes instead of just the touched attribute. Traversing
 * from one shared `root` and filtering by ancestry keeps a single path tree intact.
 */
function isWithin(path, ancestorNode) {
    let current = path;
    while (current) {
        if (current.node === ancestorNode)
            return true;
        current = current.parentPath;
    }
    return false;
}
function findComponentFunctionBody(root) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates = [];
    root.find(j.VariableDeclarator).forEach((path) => {
        const init = path.node.init;
        if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) {
            candidates.push(path.get("init"));
        }
    });
    root.find(j.FunctionDeclaration).forEach((path) => {
        candidates.push(path);
    });
    // Prefer whichever candidate is actually JSX-producing (has a JSXElement/JSXFragment
    // somewhere in its body) - this filters out small non-component helpers declared
    // above the component (e.g. a standalone `isUrlAbsolute` utility).
    for (const candidate of candidates) {
        const body = candidate.node.body;
        if (!body)
            continue;
        const hasJsx = root.find(j.JSXElement).filter((p) => isWithin(p, body)).size() > 0 ||
            root.find(j.JSXFragment).filter((p) => isWithin(p, body)).size() > 0;
        if (hasJsx)
            return candidate;
    }
    return candidates[0] ?? null;
}
function objectPatternPropertyLocalName(prop) {
    if (prop.type !== "ObjectProperty" && prop.type !== "Property")
        return null;
    const key = prop.key;
    const keyName = key.type === "Identifier" ? key.name : key.type === "StringLiteral" ? key.value : null;
    if (!keyName)
        return null;
    if (prop.value.type === "Identifier")
        return { keyName, localName: prop.value.name };
    return null; // nested pattern - handled by caller
}
/**
 * Once a fields-object local is known (e.g. `fields` in `const {fields} = module`), a
 * component may destructure individual field values out of it in a later, separate
 * statement - `const { title, description } = fields` - and reference them as bare
 * identifiers rather than `fields.title`. Finds every such destructure and returns the
 * field-value bindings it introduces.
 */
function findSubsequentFieldValueBindings(root, componentFn, fieldsLocalName) {
    const bindings = [];
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, componentFn.node.body))
        .forEach((path) => {
        const init = path.node.init;
        if (init?.type !== "Identifier" || init.name !== fieldsLocalName)
            return;
        const id = path.node.id;
        if (id.type !== "ObjectPattern")
            return;
        for (const prop of id.properties) {
            if (prop.type === "RestElement" || prop.type === "SpreadPropertyPattern")
                continue;
            const parsed = objectPatternPropertyLocalName(prop);
            if (parsed)
                bindings.push({ kind: "fieldValue", localName: parsed.localName, fieldName: parsed.keyName });
        }
    });
    return bindings;
}
/** Detects `module` / `dynamicPageItem` locals bound in the component's first parameter. */
function findTopLevelPropBindings(componentFn) {
    const params = componentFn.node.params ?? [];
    const first = params[0];
    const result = {};
    if (!first || first.type !== "ObjectPattern")
        return result;
    for (const prop of first.properties) {
        const parsed = objectPatternPropertyLocalName(prop);
        if (!parsed)
            continue;
        if (parsed.keyName === "module")
            result.moduleLocal = parsed.localName;
        if (parsed.keyName === "dynamicPageItem")
            result.dynamicPageItemLocal = parsed.localName;
    }
    return result;
}
/** Walks an ObjectPattern (the LHS of a destructure) collecting fieldsObject / fieldValue bindings. */
function bindingsFromFieldsPattern(pattern) {
    const bindings = [];
    for (const prop of pattern.properties ?? []) {
        if (prop.type === "RestElement" || prop.type === "SpreadPropertyPattern")
            continue;
        const key = prop.key;
        const keyName = key?.type === "Identifier" ? key.name : key?.type === "StringLiteral" ? key.value : null;
        if (!keyName)
            continue;
        if (prop.value.type === "Identifier") {
            // `fields`/`contentID` are the container bindings themselves, handled separately -
            // they are never field *values* even though they appear as plain identifiers here.
            if (keyName === "contentID" || keyName === "contentid")
                continue;
            if (keyName === "fields") {
                bindings.push({ kind: "fieldsObject", localName: prop.value.name });
                continue;
            }
            bindings.push({ kind: "fieldValue", localName: prop.value.name, fieldName: keyName });
        }
        else if (prop.value.type === "ObjectPattern") {
            // nested: `fields: { textblob }` - each grandchild property is itself a field
            for (const nested of prop.value.properties) {
                const parsed = objectPatternPropertyLocalName(nested);
                if (parsed) {
                    bindings.push({ kind: "fieldValue", localName: parsed.localName, fieldName: parsed.keyName });
                }
            }
        }
    }
    return bindings;
}
function detectUnloadedGetContentItemPattern(root, componentFn, moduleLocal, getContentItemNames) {
    let found = null;
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, componentFn.node.body))
        .forEach((path) => {
        if (found)
            return;
        const init = path.node.init;
        const call = init?.type === "AwaitExpression" ? init.argument : init;
        if (!call || call.type !== "CallExpression")
            return;
        if (call.callee.type !== "Identifier" || !getContentItemNames.has(call.callee.name))
            return;
        const configArg = call.arguments[0];
        if (!configArg || configArg.type !== "ObjectExpression")
            return;
        const referencesModule = configArg.properties.some((p) => {
            const value = p.value;
            return value?.type === "MemberExpression" && value.object.type === "Identifier" && value.object.name === moduleLocal;
        });
        if (!referencesModule)
            return;
        const lhs = path.node.id;
        if (lhs.type === "ObjectPattern") {
            const bindings = bindingsFromFieldsPattern(lhs);
            let contentIdBinding;
            for (const prop of lhs.properties) {
                const parsed = objectPatternPropertyLocalName(prop);
                if (parsed?.keyName === "contentID" || parsed?.keyName === "contentid") {
                    contentIdBinding = {
                        kind: "contentID",
                        localName: parsed.localName,
                        expression: parsed.localName,
                        declaredAtLine: path.node.loc?.end.line,
                    };
                }
            }
            found = { bindings, pattern: "unloaded-getContentItem", contentIdBinding };
            return;
        }
        if (lhs.type === "Identifier") {
            // `const result = await getContentItem(...)` - fields/contentID destructured
            // later, often behind an `if (!result) return null` guard. Reuse the same
            // "container variable, later destructured" detector the loaded-module/
            // dynamicPageItem patterns use, just rooted at this local instead of `module`.
            const direct = detectDirectMemberBinding(root, componentFn, lhs.name, "fields");
            if (direct) {
                found = { bindings: [direct.fieldsBinding], pattern: "unloaded-getContentItem", contentIdBinding: direct.contentIdBinding };
            }
        }
    });
    return found;
}
function detectDirectMemberBinding(root, componentFn, rootLocal, fieldsPropertyName) {
    // `const post = dynamicPageItem.fields` / `const {fields, contentID} = module`
    let fieldsBinding = null;
    let contentIdBinding = null;
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, componentFn.node.body))
        .forEach((path) => {
        const init = path.node.init;
        if (init?.type === "MemberExpression" &&
            init.object.type === "Identifier" &&
            init.object.name === rootLocal &&
            init.property.type === "Identifier") {
            if (init.property.name === fieldsPropertyName && path.node.id.type === "Identifier") {
                fieldsBinding = { kind: "fieldsObject", localName: path.node.id.name };
            }
            if (init.property.name === "contentID" && path.node.id.type === "Identifier") {
                contentIdBinding = { kind: "contentID", localName: path.node.id.name, expression: path.node.id.name, declaredAtLine: path.node.loc?.end.line };
            }
        }
        if (init?.type === "Identifier" && init.name === rootLocal && path.node.id.type === "ObjectPattern") {
            for (const prop of path.node.id.properties) {
                const parsed = objectPatternPropertyLocalName(prop);
                if (parsed?.keyName === fieldsPropertyName)
                    fieldsBinding = { kind: "fieldsObject", localName: parsed.localName };
                if (parsed?.keyName === "contentID") {
                    contentIdBinding = {
                        kind: "contentID",
                        localName: parsed.localName,
                        expression: parsed.localName,
                        declaredAtLine: path.node.loc?.end.line,
                    };
                }
            }
        }
    });
    if (!fieldsBinding)
        return null;
    if (!contentIdBinding) {
        // fall back to the raw member-expression text so we can still decorate the component root
        contentIdBinding = { kind: "contentID", localName: "", expression: `${rootLocal}.contentID` };
    }
    return { fieldsBinding, contentIdBinding };
}
function isBindingDeclarationSite(path) {
    const parent = path.parentPath?.node;
    const grandparent = path.parentPath?.parentPath?.node;
    if (!parent || !grandparent)
        return false;
    const inDestructureProperty = (parent.type === "ObjectProperty" || parent.type === "Property") &&
        grandparent.type === "ObjectPattern" &&
        // For a shorthand pattern property (`{ textblob }`), Babel emits two distinct
        // Identifier nodes - `key` and `value` - that both name the same binding, so
        // either one occurring here is a declaration site, not a usage.
        (parent.value === path.node || (parent.shorthand && parent.key === path.node));
    const isPatternItself = parent.type === "ObjectPattern" || parent.type === "ArrayPattern";
    const isVariableDeclaratorId = parent.type === "VariableDeclarator" && parent.id === path.node;
    return inDestructureProperty || isPatternItself || isVariableDeclaratorId;
}
/**
 * The next `count` structurally distinct ancestor nodes above `path`, by node identity.
 * ast-types inserts an extra NodePath hop for array-valued properties (e.g.
 * `CallExpression.arguments`, `JSXOpeningElement.attributes`) whose `.node` resolves to
 * the same owning node as the next hop - `.parentPath` alone over-counts those as two
 * levels. Deduplicating by node identity gives the true ancestor chain regardless.
 */
function distinctAncestorNodes(path, count) {
    const result = [];
    let current = path.parentPath;
    let last = path.node;
    while (current && result.length < count) {
        if (current.node !== last) {
            result.push(current.node);
            last = current.node;
        }
        current = current.parentPath;
    }
    return result;
}
function classifyUsage(startPath) {
    let current = startPath;
    let isHtml = false;
    while (current?.parentPath) {
        const parent = current.parentPath;
        const parentNode = parent.node;
        if (parentNode.type === "LogicalExpression" && parentNode.operator === "&&" && parentNode.left === current.node) {
            return { renderClass: "guard", targetPath: null, isHtml, reason: "used only as a truthiness guard, not rendered" };
        }
        if (parentNode.type === "ConditionalExpression" && parentNode.test === current.node) {
            return { renderClass: "guard", targetPath: null, isHtml, reason: "used only as a ternary test, not rendered" };
        }
        if (parentNode.type === "CallExpression" && parentNode.arguments.includes(current.node)) {
            const callee = parentNode.callee;
            const calleeName = callee.type === "Identifier" ? callee.name : null;
            // Only trust the call as a passthrough when its return value lands directly in a
            // JSX attribute (e.g. `dangerouslySetInnerHTML={renderHTML(fields.body)}`) - then
            // the containing element genuinely is what displays the field. A render*-named
            // call used as a JSX *child* (`{renderLink(fields.link.href)}`) constructs an
            // entirely separate subtree this tool has no visibility into, so it still counts
            // as indirect regardless of the callee's name.
            const [, container, attribute] = distinctAncestorNodes(current, 3);
            const usedAsAttributeValue = container?.type === "JSXExpressionContainer" && attribute?.type === "JSXAttribute";
            if (calleeName && usedAsAttributeValue && isRenderPassthroughName(calleeName)) {
                isHtml = true;
                current = parent; // treat the whole call as the usage node and keep walking up
                continue;
            }
            return {
                renderClass: "indirect",
                targetPath: null,
                isHtml,
                reason: `value is passed as an argument to ${calleeName ? `${calleeName}()` : "a function call"} before being rendered`,
            };
        }
        if (parentNode.type === "JSXElement") {
            return { renderClass: "render", targetPath: parent, isHtml };
        }
        current = parent;
    }
    return { renderClass: "indirect", targetPath: null, isHtml, reason: "no containing JSX element found" };
}
function ancestorChain(path) {
    const chain = [];
    let current = path;
    while (current) {
        chain.push({ node: current.node, path: current });
        current = current.parentPath;
    }
    return chain.reverse();
}
/**
 * Finds the structural lowest common ancestor of several JSXElement paths, then climbs
 * further up if that ancestor isn't itself a JSXElement (e.g. the branches of a ternary
 * share a ConditionalExpression, not a JSX node - only an actual element can hold an
 * attribute). Returns null if no common JSXElement ancestor exists at all (e.g. the
 * usages live under separate early-return JSX trees).
 */
function lowestCommonAncestor(paths) {
    if (paths.length === 1)
        return paths[0];
    const chains = paths.map(ancestorChain);
    let i = 0;
    while (chains.every((c) => c[i] && c[i].node === chains[0][i].node))
        i++;
    let candidate = chains[0][i - 1]?.path;
    while (candidate && candidate.node.type !== "JSXElement")
        candidate = candidate.parentPath;
    return candidate ?? null;
}
/**
 * If `paths` diverge at a shared ConditionalExpression - one group under the
 * consequent, another under the alternate - the branches are mutually exclusive at
 * runtime (only one ever renders), so each branch can safely carry its own copy of the
 * field's attribute instead of forcing a single shared ancestor. This is both more
 * precise (each target is the tightest element that already wraps just this field) and
 * safer (it can't accidentally swallow sibling content the way climbing above the
 * ternary could). Returns null when the paths don't split this cleanly along one
 * ternary - the caller falls back to a single merged ancestor.
 */
function splitByConditionalBranches(paths) {
    if (paths.length < 2)
        return null;
    const chains = paths.map(ancestorChain);
    let i = 0;
    while (chains.every((c) => c[i] && c[i].node === chains[0][i].node))
        i++;
    const branchPoint = chains[0][i - 1]?.node;
    if (!branchPoint || branchPoint.type !== "ConditionalExpression")
        return null;
    const consequentGroup = [];
    const alternateGroup = [];
    for (let p = 0; p < paths.length; p++) {
        const divergentNode = chains[p][i]?.node;
        if (divergentNode === branchPoint.consequent)
            consequentGroup.push(paths[p]);
        else if (divergentNode === branchPoint.alternate)
            alternateGroup.push(paths[p]);
        else
            return null; // diverges somewhere other than this ternary's two branches
    }
    if (consequentGroup.length === 0 || alternateGroup.length === 0)
        return null;
    const targets = [lowestCommonAncestor(consequentGroup), lowestCommonAncestor(alternateGroup)];
    return targets.every(Boolean) ? targets : null;
}
/**
 * True if some *other* field's render usage lives inside `targetNode`. A field rendered
 * in multiple places gets a shared ancestor as one of its targets when the render sites
 * don't split cleanly into mutually-exclusive branches - but if that ancestor also
 * wraps a sibling field's rendered content (e.g. a `description` paragraph next to the
 * ternary), tagging it would make editing this field overwrite the sibling's DOM too.
 * Safer to leave it unresolved.
 */
function ancestorSwallowsOtherField(targetNode, fieldName, usagesByField) {
    for (const [otherFieldName, usages] of usagesByField) {
        if (otherFieldName === fieldName)
            continue;
        for (const usage of usages) {
            if (usage.renderClass === "render" && usage.path && isWithin(usage.path, targetNode))
                return true;
        }
    }
    return false;
}
const FUNCTION_NODE_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
/** The nearest enclosing function of `path`, walking upward (stops at the first function boundary). */
function nearestEnclosingFunction(path) {
    let current = path.parentPath;
    while (current) {
        if (FUNCTION_NODE_TYPES.has(current.node.type))
            return current.node;
        current = current.parentPath;
    }
    return null;
}
function findComponentRoots(root, componentFn, contentIdBinding) {
    const roots = [];
    root
        .find(j.ReturnStatement)
        .filter((path) => isWithin(path, componentFn.node.body))
        .forEach((path) => {
        // Skip returns that belong to a nested helper function (e.g. a local `generateLink`
        // closure), and returns that occur before the contentID binding is even declared
        // (an early-return guard clause) - neither has `contentID` validly in scope.
        if (nearestEnclosingFunction(path) !== componentFn.node)
            return;
        if (contentIdBinding.declaredAtLine && (path.node.loc?.start.line ?? Infinity) < contentIdBinding.declaredAtLine)
            return;
        const arg = path.node.argument;
        if (!arg)
            return;
        if (arg.type === "JSXElement") {
            roots.push({ path: path.get("argument"), alreadyDecorated: hasAttribute(arg, "data-agility-component") });
        }
        else if (arg.type === "JSXFragment") {
            const children = arg.children ?? [];
            const elementChildren = children.filter((c) => c.type === "JSXElement");
            if (elementChildren.length === 1) {
                const idx = children.indexOf(elementChildren[0]);
                roots.push({
                    path: path.get("argument").get("children").get(idx),
                    alreadyDecorated: hasAttribute(elementChildren[0], "data-agility-component"),
                });
            }
        }
    });
    return roots;
}
function hasAttribute(jsxElement, attrName) {
    return (jsxElement.openingElement?.attributes ?? []).some((a) => a.type === "JSXAttribute" && a.name?.name === attrName);
}
function fieldAlreadyDecorated(root, fieldName) {
    let found = false;
    root.find(j.JSXAttribute, { name: { name: "data-agility-field" } }).forEach((path) => {
        const value = path.node.value;
        if (value?.type === "StringLiteral" && value.value === fieldName)
            found = true;
    });
    return found;
}
function extractSchemaFieldNames(root) {
    const names = new Set();
    let any = false;
    root.find(j.TSInterfaceDeclaration).forEach((path) => {
        any = true;
        for (const member of path.node.body.body) {
            if (member.type === "TSPropertySignature" && member.key.type === "Identifier")
                names.add(member.key.name);
        }
    });
    root.find(j.TSTypeAliasDeclaration).forEach((path) => {
        if (path.node.typeAnnotation.type !== "TSTypeLiteral")
            return;
        any = true;
        for (const member of path.node.typeAnnotation.members) {
            if (member.type === "TSPropertySignature" && member.key.type === "Identifier")
                names.add(member.key.name);
        }
    });
    return any ? Array.from(names) : null;
}
export function analyzeComponentFile(filePath, moduleName) {
    let source;
    try {
        source = readFileSync(filePath, "utf-8");
    }
    catch (err) {
        return {
            filePath,
            moduleName,
            bindingPattern: "none",
            componentRoots: [],
            fields: [],
            schemaFieldNames: null,
            parseError: `could not read file: ${err.message}`,
        };
    }
    let root;
    try {
        root = j(source);
    }
    catch (err) {
        return {
            filePath,
            moduleName,
            bindingPattern: "none",
            componentRoots: [],
            fields: [],
            schemaFieldNames: null,
            parseError: `parse error: ${err.message}`,
        };
    }
    const componentFn = findComponentFunctionBody(root);
    const schemaFieldNames = extractSchemaFieldNames(root);
    if (!componentFn) {
        return {
            filePath,
            moduleName,
            bindingPattern: "none",
            componentRoots: [],
            fields: [],
            schemaFieldNames,
            parseError: "no JSX-producing component function found",
        };
    }
    const getContentItemNames = importedLocalNames(root, (s) => /getContentItem$/.test(s));
    const { moduleLocal, dynamicPageItemLocal } = findTopLevelPropBindings(componentFn);
    let bindings = [];
    let bindingPattern = "none";
    let contentIdBinding;
    if (moduleLocal) {
        const unloaded = detectUnloadedGetContentItemPattern(root, componentFn, moduleLocal, getContentItemNames);
        if (unloaded) {
            bindings = unloaded.bindings;
            bindingPattern = unloaded.pattern;
            contentIdBinding = unloaded.contentIdBinding;
        }
        else {
            const direct = detectDirectMemberBinding(root, componentFn, moduleLocal, "fields");
            if (direct) {
                bindings = [direct.fieldsBinding];
                bindingPattern = "loaded-module";
                contentIdBinding = direct.contentIdBinding;
            }
        }
    }
    if (bindingPattern === "none" && dynamicPageItemLocal) {
        const direct = detectDirectMemberBinding(root, componentFn, dynamicPageItemLocal, "fields");
        if (direct) {
            bindings = [direct.fieldsBinding];
            bindingPattern = "dynamicPageItem";
            contentIdBinding = direct.contentIdBinding;
        }
    }
    const fieldsObjectNames = new Set(bindings.filter((b) => b.kind === "fieldsObject").map((b) => b.localName));
    for (const fieldsLocalName of fieldsObjectNames) {
        bindings.push(...findSubsequentFieldValueBindings(root, componentFn, fieldsLocalName));
    }
    const fieldValueBindings = bindings.filter((b) => b.kind === "fieldValue");
    const usagesByField = new Map();
    const pushUsage = (fieldName, usage) => {
        if (!usagesByField.has(fieldName))
            usagesByField.set(fieldName, []);
        usagesByField.get(fieldName).push(usage);
    };
    const bodyNode = componentFn.node.body;
    if (fieldsObjectNames.size > 0) {
        root
            .find(j.MemberExpression, { object: { type: "Identifier" } })
            .filter((path) => isWithin(path, bodyNode))
            .forEach((path) => {
            const objectName = path.node.object.name;
            if (!fieldsObjectNames.has(objectName))
                return;
            const property = path.node.property;
            const fieldName = property.type === "Identifier" ? property.name : property.type === "StringLiteral" ? property.value : null;
            if (!fieldName)
                return;
            const { renderClass, targetPath, reason, isHtml } = classifyUsage(path);
            pushUsage(fieldName, { fieldName, renderClass, line: path.node.loc?.start.line ?? 0, column: path.node.loc?.start.column ?? 0, reason, path: targetPath });
            if (isHtml)
                usagesByField.get(fieldName).at(-1).reason = usagesByField.get(fieldName).at(-1).reason ?? "html";
        });
    }
    for (const fv of fieldValueBindings) {
        if (fv.kind !== "fieldValue")
            continue;
        root
            .find(j.Identifier, { name: fv.localName })
            .filter((path) => isWithin(path, bodyNode))
            .forEach((path) => {
            if (isBindingDeclarationSite(path))
                return;
            const { renderClass, targetPath, reason, isHtml } = classifyUsage(path);
            pushUsage(fv.fieldName, {
                fieldName: fv.fieldName,
                renderClass,
                line: path.node.loc?.start.line ?? 0,
                column: path.node.loc?.start.column ?? 0,
                reason: isHtml ? "html" : reason,
                path: targetPath,
            });
        });
    }
    const fields = [];
    for (const [fieldName, usages] of usagesByField) {
        const alreadyDecorated = fieldAlreadyDecorated(root, fieldName);
        const knownField = schemaFieldNames ? schemaFieldNames.includes(fieldName) : true;
        if (alreadyDecorated) {
            fields.push({ fieldName, status: "already-decorated", usages, knownField });
            continue;
        }
        const indirectUsage = usages.find((u) => u.renderClass === "indirect");
        const renderUsages = usages.filter((u) => u.renderClass === "render");
        if (indirectUsage) {
            fields.push({ fieldName, status: "unresolved", reason: indirectUsage.reason, usages, knownField });
        }
        else if (renderUsages.length === 0) {
            fields.push({ fieldName, status: "unresolved", reason: "field is only referenced in guards/conditions, never directly rendered", usages, knownField });
        }
        else {
            const isHtml = usages.some((u) => u.reason === "html");
            const renderPaths = renderUsages.map((u) => u.path);
            let targets = splitByConditionalBranches(renderPaths);
            if (!targets) {
                const merged = lowestCommonAncestor(renderPaths);
                targets = merged ? [merged] : [];
            }
            if (targets.length === 0) {
                fields.push({ fieldName, status: "unresolved", reason: "rendered in multiple places with no common enclosing element", usages, knownField });
            }
            else if (targets.some((t) => ancestorSwallowsOtherField(t.node, fieldName, usagesByField))) {
                fields.push({
                    fieldName,
                    status: "unresolved",
                    reason: "rendered in multiple places, but a shared enclosing element also wraps another field's rendered content",
                    usages,
                    knownField,
                });
            }
            else {
                fields.push({ fieldName, status: "placed", targetPaths: targets, isHtml, usages, knownField });
            }
        }
    }
    const componentRoots = contentIdBinding ? findComponentRoots(root, componentFn, contentIdBinding) : [];
    return {
        filePath,
        moduleName,
        bindingPattern,
        contentIdBinding,
        componentRoots,
        fields,
        schemaFieldNames,
        rootCollection: root,
    };
}
export { j };
//# sourceMappingURL=analyze.js.map