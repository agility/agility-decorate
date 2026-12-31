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
    const binding = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
    if (binding.type === "Identifier")
        return { keyName, localName: binding.name };
    return null; // nested pattern - handled by caller
}
/**
 * Once a fields-object local is known (e.g. `fields` in `const {fields} = module`), a
 * component may destructure individual field values out of it in a later, separate
 * statement - `const { title, description } = fields` - and reference them as bare
 * identifiers rather than `fields.title`. Finds every such destructure and returns the
 * field-value bindings it introduces.
 */
function findSubsequentFieldValueBindings(root, scopeBody, fieldsLocalName) {
    const bindings = [];
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, scopeBody))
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
/**
 * Recursively collects every field name referenced via one of `fieldRootMatchers`
 * within `node` - not just a bare `fields.x`, but also a `||`/`??` fallback between two
 * candidates (`fields.a || fields.b`, or `fields.a || "literal"`), a ternary that reads
 * the field in its test and/or consequent (`fields.a ? fields.a.b : fallback`), and an
 * array literal - optionally `.filter()`ed - whose elements are field references
 * (`[fields.a, fields.b].filter(Boolean)`).
 *
 * Deliberately over-inclusive for `||`/ternary: both candidates might not actually be
 * the one shown at runtime, but treating both as "referenced here" is safe - the
 * existing same-target conflict detection in placeFields already resolves the case
 * where two fields both resolve to one render location by flagging the loser as
 * unresolved rather than silently mis-placing it.
 */
function fieldNamesReferencedIn(node, fieldRootMatchers) {
    const names = new Set();
    function visit(n) {
        if (!n)
            return;
        if (n.type === "MemberExpression") {
            if (!n.computed && fieldRootMatchers.some((m) => m(n.object))) {
                const prop = n.property;
                const fieldName = prop.type === "Identifier" ? prop.name : prop.type === "StringLiteral" ? prop.value : null;
                if (fieldName)
                    names.add(fieldName);
                return;
            }
            visit(n.object); // e.g. `fields.redirectURL.href` - the field root is one level down
            return;
        }
        if (n.type === "LogicalExpression" && (n.operator === "||" || n.operator === "??")) {
            visit(n.left);
            visit(n.right);
            return;
        }
        if (n.type === "ConditionalExpression") {
            visit(n.test);
            visit(n.consequent);
            visit(n.alternate);
            return;
        }
        if (n.type === "ArrayExpression") {
            for (const el of n.elements)
                visit(el);
            return;
        }
        if (n.type === "CallExpression" &&
            n.callee?.type === "MemberExpression" &&
            !n.callee.computed &&
            n.callee.property.type === "Identifier" &&
            n.callee.property.name === "filter" &&
            n.callee.object.type === "ArrayExpression") {
            // `[fields.a, fields.b].filter(predicate)` - descend into the array literal
            // being filtered (its elements are still the original field values, just with
            // some possibly dropped), not the predicate function (a separate scope, not
            // evaluated against fields here). Deliberately narrow to this one shape - an
            // arbitrary method chain like `fields.title.charAt(0).toUpperCase()` transforms
            // the value entirely and must NOT be treated as if the field were rendered
            // wherever the transformed result ends up.
            visit(n.callee.object);
            return;
        }
    }
    visit(node);
    return names;
}
/**
 * Finds `const x = <expression referencing one or more fields via fieldRootMatchers>`
 * statements - beyond the plain destructure `findSubsequentFieldValueBindings` handles -
 * and returns the field-value bindings they introduce. A single local can end up bound
 * to more than one field name (the `||`/array-literal cases); collectFieldUsages already
 * handles multiple bindings sharing one localName correctly, scanning for it once per
 * binding and attributing each occurrence to that binding's own field name.
 */
function findDerivedFieldValueBindings(root, scopeBody, fieldRootMatchers) {
    const bindings = [];
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, scopeBody))
        .forEach((path) => {
        if (path.node.id.type !== "Identifier")
            return; // destructures are handled by findSubsequentFieldValueBindings
        const localName = path.node.id.name;
        for (const fieldName of fieldNamesReferencedIn(path.node.init, fieldRootMatchers)) {
            bindings.push({ kind: "fieldValue", localName, fieldName });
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
        const parsed = objectPatternPropertyLocalName(prop);
        if (parsed) {
            const { keyName, localName } = parsed;
            // `fields`/`contentID` are the container bindings themselves, handled separately -
            // they are never field *values* even though they appear as plain identifiers here.
            if (keyName === "contentID" || keyName === "contentid")
                continue;
            if (keyName === "fields") {
                bindings.push({ kind: "fieldsObject", localName });
                continue;
            }
            bindings.push({ kind: "fieldValue", localName, fieldName: keyName });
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
            const direct = detectDirectMemberBinding(root, componentFn.node.body, lhs.name, "fields");
            if (direct) {
                found = { bindings: [direct.fieldsBinding], pattern: "unloaded-getContentItem", contentIdBinding: direct.contentIdBinding };
            }
        }
    });
    return found;
}
function detectDirectMemberBinding(root, scopeBody, rootLocal, fieldsPropertyName) {
    // `const post = dynamicPageItem.fields` / `const {fields, contentID} = module`
    let fieldsBinding = null;
    let contentIdBinding = null;
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, scopeBody))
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
    const isDefaultBinding = parent.type === "AssignmentPattern" && parent.left === path.node;
    const isPatternItself = parent.type === "ObjectPattern" || parent.type === "ArrayPattern";
    const isVariableDeclaratorId = parent.type === "VariableDeclarator" && parent.id === path.node;
    return inDestructureProperty || isDefaultBinding || isPatternItself || isVariableDeclaratorId;
}
const PROPERTY_KEY_PARENT_TYPES = new Set(["ObjectProperty", "Property", "TSPropertySignature", "TSMethodSignature", "ClassProperty", "PropertyDefinition"]);
/**
 * True if `path` is merely a *key* - an object literal property name, an interface/type
 * member name, a class property name - that happens to share text with a field-value
 * binding's local variable name, rather than an actual read of that variable. `{
 * caseStudies: minCaseStudies }` has a property named "caseStudies" that has nothing to
 * do with a same-named local variable elsewhere in scope; matching bare identifiers by
 * name alone (as the field-value-binding scan does) would otherwise mistake this label
 * for a genuine usage. For a shorthand property (`{ caseStudies }`), Babel emits two
 * distinct Identifier nodes for the same token - the `value` node (not excluded here)
 * already captures the real usage, so excluding the `key` node here just avoids
 * double-counting the same occurrence, not losing it.
 */
function isPropertyKeyNode(path) {
    const parent = path.parentPath?.node;
    if (!parent)
        return false;
    if (parent.type === "JSXAttribute")
        return parent.name === path.node;
    return PROPERTY_KEY_PARENT_TYPES.has(parent.type) && parent.key === path.node;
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
const EQUALITY_OPERATORS = new Set(["===", "==", "!==", "!="]);
function classifyUsage(startPath) {
    let current = startPath;
    let isHtml = false;
    while (current?.parentPath) {
        const parent = current.parentPath;
        const parentNode = parent.node;
        if (parentNode.type === "LogicalExpression" && parentNode.operator === "&&" && parentNode.left === current.node) {
            return { renderClass: "guard", targetPath: null, isHtml, isAttributeUsage: false, reason: "used only as a truthiness guard, not rendered" };
        }
        if (parentNode.type === "ConditionalExpression" && parentNode.test === current.node) {
            return { renderClass: "guard", targetPath: null, isHtml, isAttributeUsage: false, reason: "used only as a ternary test, not rendered" };
        }
        if (parentNode.type === "BinaryExpression" && EQUALITY_OPERATORS.has(parentNode.operator) && (parentNode.left === current.node || parentNode.right === current.node)) {
            // `fields.darkMode === "true"` - a boolean/enum comparison, typically assigned to
            // a local that only ever drives conditional styling or logic (`clsx(darkMode ?
            // ... : ...)`) elsewhere. The comparison's result is a boolean, not the field's
            // value - nothing about this usage renders the field itself.
            return { renderClass: "guard", targetPath: null, isHtml, isAttributeUsage: false, reason: "used only in an equality comparison, not directly rendered" };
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
                isAttributeUsage: false,
                reason: `value is passed as an argument to ${calleeName ? `${calleeName}()` : "a function call"} before being rendered`,
                indirectCalleeName: calleeName ?? undefined,
            };
        }
        if (parentNode.type === "JSXElement") {
            // If the last hop before reaching the element is the opening element itself,
            // this usage backs one of its JSX attributes (href, src, ...) rather than being
            // rendered as child content - it doesn't compete with other fields for the same
            // children, so callers can treat it more leniently than a child-position usage.
            const isAttributeUsage = current.node.type === "JSXOpeningElement";
            return { renderClass: "render", targetPath: parent, isHtml, isAttributeUsage };
        }
        current = parent;
    }
    return { renderClass: "indirect", targetPath: null, isHtml, isAttributeUsage: false, reason: "no containing JSX element found" };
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
/**
 * Finds the JSX root(s) a function actually returns, so a component-root attribute can be
 * placed on them. Handles both a block body (`function() { ...; return <div/> }` - may
 * have several early-return branches) and a concise arrow body (`() => (<div/>)`, where
 * the body IS the returned JSX directly - there's no ReturnStatement node to find at
 * all). Used for both the top-level component function (checking `data-agility-component`)
 * and each list-item callback (checking `data-agility-nested-listitem`, since a list item
 * is never its own page module and is decorated with that instead) - `decorationAttr`
 * selects which.
 */
function findFunctionJsxRoots(root, fnPath, declaredAtLine, decorationAttr = "data-agility-component") {
    const roots = [];
    const fnNode = fnPath.node;
    const body = fnNode.body;
    const collectFrom = (argPath, arg) => {
        if (!arg)
            return;
        if (arg.type === "JSXElement") {
            roots.push({ path: argPath, alreadyDecorated: hasAttribute(arg, decorationAttr) });
        }
        else if (arg.type === "JSXFragment") {
            const children = arg.children ?? [];
            const elementChildren = children.filter((c) => c.type === "JSXElement");
            if (elementChildren.length === 1) {
                const idx = children.indexOf(elementChildren[0]);
                roots.push({
                    path: argPath.get("children").get(idx),
                    alreadyDecorated: hasAttribute(elementChildren[0], decorationAttr),
                });
            }
        }
    };
    if (fnNode.type === "ArrowFunctionExpression" && body.type !== "BlockStatement") {
        collectFrom(fnPath.get("body"), body);
        return roots;
    }
    root
        .find(j.ReturnStatement)
        .filter((path) => isWithin(path, body))
        .forEach((path) => {
        // Skip returns that belong to a nested helper function (e.g. a local `generateLink`
        // closure), and returns that occur before the contentID binding is even declared
        // (an early-return guard clause) - neither has `contentID` validly in scope.
        if (nearestEnclosingFunction(path) !== fnNode)
            return;
        if (declaredAtLine && (path.node.loc?.start.line ?? Infinity) < declaredAtLine)
            return;
        collectFrom(path.get("argument"), path.node.argument);
    });
    return roots;
}
function hasAttribute(jsxElement, attrName) {
    return (jsxElement.openingElement?.attributes ?? []).some((a) => a.type === "JSXAttribute" && a.name?.name === attrName);
}
/** The string value of a target element's existing `data-agility-field` attribute, if any - regardless of what field name it names. Distinguishes "already decorated for *this* field" from "already decorated for some *other* (likely mistyped/copy-pasted) field name", which the transform layer would otherwise silently refuse to overwrite. */
function existingFieldAttributeValue(targetNode) {
    const attr = (targetNode.openingElement?.attributes ?? []).find((a) => a.type === "JSXAttribute" && a.name?.name === "data-agility-field");
    if (!attr)
        return null;
    return attr.value?.type === "StringLiteral" ? attr.value.value : "(non-string value)";
}
/** Scoped to `scopeBody` so a field name shared between the component's own fields and a
 *  nested list item's fields (or between two sibling lists) doesn't get one mistaken for
 *  the other already being decorated. */
function fieldAlreadyDecorated(root, scopeBody, fieldName) {
    let found = false;
    root
        .find(j.JSXAttribute, { name: { name: "data-agility-field" } })
        .filter((path) => isWithin(path, scopeBody))
        .forEach((path) => {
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
function identifierFieldRoot(name) {
    return (objectNode) => objectNode.type === "Identifier" && objectNode.name === name;
}
function memberFieldRoot(objectName, propertyName) {
    return (objectNode) => objectNode.type === "MemberExpression" &&
        !objectNode.computed &&
        objectNode.object.type === "Identifier" &&
        objectNode.object.name === objectName &&
        objectNode.property.type === "Identifier" &&
        objectNode.property.name === propertyName;
}
/** Scans `scopeBody` for every usage of the fields matched by `fieldRootMatchers` (direct `object.field` member access) plus every usage of any already-destructured `fieldValueBindings` locals, classifying each and grouping by field name. */
function collectFieldUsages(root, scopeBody, fieldRootMatchers, fieldValueBindings) {
    const usagesByField = new Map();
    const pushUsage = (fieldName, usage) => {
        if (!usagesByField.has(fieldName))
            usagesByField.set(fieldName, []);
        usagesByField.get(fieldName).push(usage);
    };
    if (fieldRootMatchers.length > 0) {
        root
            .find(j.MemberExpression)
            .filter((path) => isWithin(path, scopeBody))
            .forEach((path) => {
            if (!fieldRootMatchers.some((m) => m(path.node.object)))
                return;
            const property = path.node.property;
            const fieldName = property.type === "Identifier" ? property.name : property.type === "StringLiteral" ? property.value : null;
            if (!fieldName)
                return;
            const { renderClass, targetPath, reason, isHtml, isAttributeUsage, indirectCalleeName } = classifyUsage(path);
            pushUsage(fieldName, {
                fieldName,
                renderClass,
                line: path.node.loc?.start.line ?? 0,
                column: path.node.loc?.start.column ?? 0,
                reason,
                path: targetPath,
                isAttributeUsage,
                indirectCalleeName,
            });
            if (isHtml)
                usagesByField.get(fieldName).at(-1).reason = usagesByField.get(fieldName).at(-1).reason ?? "html";
        });
    }
    for (const fv of fieldValueBindings) {
        if (fv.kind !== "fieldValue")
            continue;
        root
            .find(j.Identifier, { name: fv.localName })
            .filter((path) => isWithin(path, scopeBody))
            .forEach((path) => {
            if (isBindingDeclarationSite(path) || isPropertyKeyNode(path))
                return;
            const { renderClass, targetPath, reason, isHtml, isAttributeUsage, indirectCalleeName } = classifyUsage(path);
            pushUsage(fv.fieldName, {
                fieldName: fv.fieldName,
                renderClass,
                line: path.node.loc?.start.line ?? 0,
                column: path.node.loc?.start.column ?? 0,
                reason: isHtml ? "html" : reason,
                path: targetPath,
                isAttributeUsage,
                indirectCalleeName,
            });
        });
    }
    return usagesByField;
}
/** Turns classified usages into placements: already-decorated, unresolved (with a reason), not-decoratable (a reference/config field), or placed on one or more target elements. */
function placeFields(root, scopeBody, usagesByField, schemaFieldNames, referenceCallNames) {
    const fields = [];
    // Tracks which field has already claimed each target node within this same scope, so a
    // second field that independently (and correctly) resolves to the identical element -
    // e.g. two scalar fields both spread onto one client component's props, as in
    // `{...{ group1Title: fields.group1Title, group2Title: fields.group2Title }}` - doesn't
    // get falsely reported as "placed" when only one data-agility-field can actually land
    // there. First-claimed wins, matching applyFieldPlacements' own first-write-wins
    // mutation order.
    const claimedTargets = new Map();
    for (const [fieldName, usages] of usagesByField) {
        const alreadyDecorated = fieldAlreadyDecorated(root, scopeBody, fieldName);
        const knownField = schemaFieldNames ? schemaFieldNames.includes(fieldName) : true;
        if (alreadyDecorated) {
            fields.push({ fieldName, status: "already-decorated", usages, knownField });
            continue;
        }
        // A field can have several indirect usages (e.g. a config value fed to both
        // getContentList's referenceName and, via some other route, one of its other
        // options) - prefer whichever one identifies it as a reference/config field, so
        // that classification wins regardless of which usage the source happens to put
        // first, rather than reporting a less useful generic reason by coincidence of
        // discovery order.
        const indirectUsage = usages.find((u) => u.renderClass === "indirect" && u.indirectCalleeName && referenceCallNames.has(u.indirectCalleeName)) ??
            usages.find((u) => u.renderClass === "indirect");
        const renderUsages = usages.filter((u) => u.renderClass === "render");
        // A field can easily have an indirect usage (e.g. building a derived value) *and* a
        // genuine render usage elsewhere (e.g. also shown directly in an <h3>) - the render
        // usage should win. Only fall back to the indirect/guard-only reasons when there is
        // no render usage to place at all.
        if (renderUsages.length === 0) {
            if (indirectUsage && indirectUsage.indirectCalleeName && referenceCallNames.has(indirectUsage.indirectCalleeName)) {
                // A reference/config field - e.g. `fields.testimonials.referencename` fed straight
                // into `getContentList(...)`, or `fields.callout.contentid` into `getContentItem(...)`.
                // It has no visual rendering of its own; the content it points to is decorated
                // separately (as a list scope, or - for a single linked item - not yet at all).
                // Reporting it as "unresolved" reads as a tool failure needing manual attention,
                // when there's genuinely nothing to place.
                fields.push({
                    fieldName,
                    status: "not-decoratable",
                    reason: `used only to configure a ${indirectUsage.indirectCalleeName}() call - not directly rendered itself`,
                    usages,
                    knownField,
                });
            }
            else if (indirectUsage) {
                fields.push({ fieldName, status: "unresolved", reason: indirectUsage.reason, usages, knownField });
            }
            else {
                // Every usage is guard-class (a truthiness/ternary/equality check) - the field
                // only ever gates behavior or styling and is never itself shown. Same "nothing
                // to place" situation as a reference/config field, just discovered through a
                // different shape - not a tool failure needing manual attention.
                fields.push({
                    fieldName,
                    status: "not-decoratable",
                    reason: "used only in guards/conditions to drive logic or styling, never directly rendered",
                    usages,
                    knownField,
                });
            }
        }
        else {
            const isHtml = usages.some((u) => u.reason === "html");
            const renderPaths = renderUsages.map((u) => u.path);
            let targets = splitByConditionalBranches(renderPaths);
            if (!targets) {
                const merged = lowestCommonAncestor(renderPaths);
                targets = merged ? [merged] : [];
            }
            // A field whose usages are all JSX attributes (href, src, ...) doesn't compete
            // with other fields for the same element's children - it's fine for its target to
            // also contain another field's rendered content (e.g. a Link wrapping a card's
            // title/image via its own href, exactly like the existing primaryCTA pattern).
            // Only a field that renders as JSX child content needs the swallow guard.
            const hasChildPositionUsage = renderUsages.some((u) => !u.isAttributeUsage);
            if (targets.length === 0) {
                fields.push({ fieldName, status: "unresolved", reason: "rendered in multiple places with no common enclosing element", usages, knownField });
                continue;
            }
            // Branch-split targets are independent elements (e.g. a ternary's two mutually-
            // exclusive branches) - a conflict on ONE of them (a pre-existing attribute for a
            // different field, another field already claiming it this pass, or it swallowing
            // a sibling field's content) shouldn't block placement on the OTHER, perfectly
            // clean targets. Only fall back to fully unresolved when every target is blocked.
            const usableTargets = [];
            let firstBlockReason = null;
            for (const t of targets) {
                const existing = existingFieldAttributeValue(t.node);
                if (existing !== null && existing !== fieldName) {
                    // The target already carries a *different* data-agility-field value - almost
                    // always a copy-paste mistake elsewhere in the file. Reporting "placed" here
                    // would be a lie: applyFieldPlacements refuses to add a second, conflicting
                    // attribute to the same element, so this would silently never actually decorate.
                    firstBlockReason ??= `target element already carries data-agility-field="${existing}" for a different field - rename it to "${fieldName}" or resolve the mismatch manually`;
                    continue;
                }
                const claimant = claimedTargets.get(t.node);
                if (claimant !== undefined) {
                    // A different field, processed earlier in this same pass, already resolved to
                    // this identical element - e.g. two scalar fields both spread onto one client
                    // component's props. Only one data-agility-field attribute can live on one
                    // element, so whichever field got here first wins; reporting this one as
                    // "placed" too would be a lie; the content model needs separate elements for
                    // each field to fully resolve this.
                    firstBlockReason ??= `target element is also claimed by field "${claimant}" - only one data-agility-field can go on one element`;
                    continue;
                }
                if (hasChildPositionUsage && ancestorSwallowsOtherField(t.node, fieldName, usagesByField)) {
                    firstBlockReason ??= "rendered in multiple places, but a shared enclosing element also wraps another field's rendered content";
                    continue;
                }
                usableTargets.push(t);
            }
            if (usableTargets.length === 0) {
                fields.push({ fieldName, status: "unresolved", reason: firstBlockReason ?? "could not determine a single render location", usages, knownField });
            }
            else {
                for (const t of usableTargets)
                    claimedTargets.set(t.node, fieldName);
                fields.push({ fieldName, status: "placed", targetPaths: usableTargets, isHtml, usages, knownField });
            }
        }
    }
    return fields;
}
/**
 * Digs through `await`, and either branch of a ternary/`&&` guard (e.g.
 * `cond ? await getContentList(...) : null`, common when the reference name itself is
 * optional), looking for a call to one of `getContentListNames`. Returns that
 * CallExpression node, or null if none is found down any of those paths.
 */
function unwrapGetContentListCall(node, getContentListNames) {
    if (!node)
        return null;
    if (node.type === "AwaitExpression")
        return unwrapGetContentListCall(node.argument, getContentListNames);
    if (node.type === "CallExpression") {
        return node.callee.type === "Identifier" && getContentListNames.has(node.callee.name) ? node : null;
    }
    if (node.type === "ConditionalExpression") {
        return unwrapGetContentListCall(node.consequent, getContentListNames) ?? unwrapGetContentListCall(node.alternate, getContentListNames);
    }
    if (node.type === "LogicalExpression") {
        return unwrapGetContentListCall(node.right, getContentListNames);
    }
    return null;
}
/** getContentList<T>({...}) calls within `scopeBody`, owned directly by `scopeFnNode` (not a deeper nested function - e.g. a still-inner list's own callback). Unlike getContentItem, referenceName is often a literal string rather than a reference to the fields object, so there's no "references module" gate here. */
function findGetContentListLocals(root, scopeBody, scopeFnNode, getContentListNames) {
    const locals = new Set();
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, scopeBody) && nearestEnclosingFunction(path) === scopeFnNode)
        .forEach((path) => {
        const call = unwrapGetContentListCall(path.node.init, getContentListNames);
        if (!call)
            return;
        if (path.node.id.type === "Identifier")
            locals.add(path.node.id.name);
    });
    return locals;
}
const TYPE_WRAPPER_EXPRESSIONS = new Set(["TSAsExpression", "TSNonNullExpression", "TSTypeAssertion"]);
/** `const blocks = lstBlocks.items` (optionally `as ContentItem<Block>[]`) - a local bound directly to one of `listLocals`' `.items`. */
function findItemsArrayLocals(root, scopeBody, scopeFnNode, listLocals) {
    const locals = new Set();
    root
        .find(j.VariableDeclarator)
        .filter((path) => isWithin(path, scopeBody) && nearestEnclosingFunction(path) === scopeFnNode)
        .forEach((path) => {
        let init = path.node.init;
        while (init && TYPE_WRAPPER_EXPRESSIONS.has(init.type))
            init = init.expression;
        if (init?.type === "MemberExpression" &&
            init.object.type === "Identifier" &&
            listLocals.has(init.object.name) &&
            init.property.type === "Identifier" &&
            init.property.name === "items" &&
            path.node.id.type === "Identifier") {
            locals.add(path.node.id.name);
        }
    });
    return locals;
}
/** Whether a `.map()` call's callee object resolves to a getContentList's items array, either directly (`lstBlocks.items.map(...)`) or via an intermediate local (`blocks.map(...)`). */
function isListItemsExpression(objectNode, listLocals, itemsArrayLocals) {
    if (objectNode.type === "Identifier" && itemsArrayLocals.has(objectNode.name))
        return true;
    return (objectNode.type === "MemberExpression" &&
        objectNode.object.type === "Identifier" &&
        listLocals.has(objectNode.object.name) &&
        objectNode.property.type === "Identifier" &&
        objectNode.property.name === "items");
}
/** `<items>.map((item) => ...)` calls within `scopeBody`, owned directly by `scopeFnNode`. Destructured callback params (`.map(({fields}) => ...)`) aren't supported yet - only a plain identifier param. */
function findMapCallbacks(root, scopeBody, scopeFnNode, listLocals, itemsArrayLocals) {
    const matches = [];
    root
        .find(j.CallExpression)
        .filter((path) => isWithin(path, scopeBody) && nearestEnclosingFunction(path) === scopeFnNode)
        .forEach((path) => {
        const callee = path.node.callee;
        if (callee.type !== "MemberExpression" || callee.computed)
            return;
        if (callee.property.type !== "Identifier" || callee.property.name !== "map")
            return;
        if (!isListItemsExpression(callee.object, listLocals, itemsArrayLocals))
            return;
        const callback = path.node.arguments[0];
        if (!callback || (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression"))
            return;
        const firstParam = callback.params?.[0];
        if (!firstParam || firstParam.type !== "Identifier")
            return; // destructured params not yet supported
        const argIndex = path.node.arguments.indexOf(callback);
        const calleeObject = callee.object;
        const objectLabel = calleeObject.type === "Identifier" ? calleeObject.name : `${calleeObject.object?.name ?? "list"}.items`;
        matches.push({
            callback: path.get("arguments").get(argIndex),
            itemParamName: firstParam.name,
            label: `${objectLabel}.map()`,
        });
    });
    return matches;
}
/**
 * Recursively analyzes every `getContentList(...).items.map((item) => ...)` loop directly
 * within `scopeBody` (owned by `scopeFnNode`) - each iteration is its own content item with
 * its own `fields`/`contentID` scope, isolated from the enclosing scope's own fields so a
 * shared field name (e.g. both have a "title") can never be conflated. A list item can
 * itself contain another list, handled by recursing into each callback's own body.
 */
function analyzeListScopes(root, scopeBody, scopeFnNode, getContentListNames, referenceCallNames, schemaFieldNames) {
    const listLocals = findGetContentListLocals(root, scopeBody, scopeFnNode, getContentListNames);
    if (listLocals.size === 0)
        return [];
    const itemsArrayLocals = findItemsArrayLocals(root, scopeBody, scopeFnNode, listLocals);
    const mapCallbacks = findMapCallbacks(root, scopeBody, scopeFnNode, listLocals, itemsArrayLocals);
    return mapCallbacks.map((match) => {
        const callbackNode = match.callback.node;
        const callbackBody = callbackNode.body;
        // Prefer an explicit destructure of {fields, contentID} from the item param if one
        // exists (robust to whatever the author named things); otherwise fall back to
        // direct `item.fields.x` / `item.contentID` member access, which needs no
        // destructure to already be valid, safe expressions.
        const direct = detectDirectMemberBinding(root, callbackBody, match.itemParamName, "fields");
        const fieldRootMatchers = direct ? [identifierFieldRoot(direct.fieldsBinding.localName)] : [memberFieldRoot(match.itemParamName, "fields")];
        const contentIdExpression = direct ? direct.contentIdBinding.expression : `${match.itemParamName}.contentID`;
        const fieldValueBindings = direct ? findSubsequentFieldValueBindings(root, callbackBody, direct.fieldsBinding.localName) : [];
        fieldValueBindings.push(...findDerivedFieldValueBindings(root, callbackBody, fieldRootMatchers));
        const usagesByField = collectFieldUsages(root, callbackBody, fieldRootMatchers, fieldValueBindings);
        const fields = placeFields(root, callbackBody, usagesByField, schemaFieldNames, referenceCallNames);
        // list items are decorated with data-agility-nested-listitem, not
        // data-agility-component - a list item has no per-instance container of its own,
        // so "already decorated" is judged by the former, not the latter.
        const componentRoots = findFunctionJsxRoots(root, match.callback, undefined, "data-agility-nested-listitem");
        const nestedLists = analyzeListScopes(root, callbackBody, callbackNode, getContentListNames, referenceCallNames, schemaFieldNames);
        return { label: match.label, contentIdExpression, componentRoots, fields, nestedLists };
    });
}
/** Whether a list scope (or any list nested within it) has any pending, resolvable decoration work. */
export function listScopeHasWork(scope) {
    if (scope.componentRoots.some((r) => !r.alreadyDecorated))
        return true;
    if (scope.fields.some((f) => f.status === "placed"))
        return true;
    return scope.nestedLists.some(listScopeHasWork);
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
            const direct = detectDirectMemberBinding(root, componentFn.node.body, moduleLocal, "fields");
            if (direct) {
                bindings = [direct.fieldsBinding];
                bindingPattern = "loaded-module";
                contentIdBinding = direct.contentIdBinding;
            }
        }
    }
    if (bindingPattern === "none" && dynamicPageItemLocal) {
        const direct = detectDirectMemberBinding(root, componentFn.node.body, dynamicPageItemLocal, "fields");
        if (direct) {
            bindings = [direct.fieldsBinding];
            bindingPattern = "dynamicPageItem";
            contentIdBinding = direct.contentIdBinding;
        }
    }
    const fieldsObjectNames = new Set(bindings.filter((b) => b.kind === "fieldsObject").map((b) => b.localName));
    const bodyNode = componentFn.node.body;
    const fieldRootMatchers = Array.from(fieldsObjectNames).map(identifierFieldRoot);
    for (const fieldsLocalName of fieldsObjectNames) {
        bindings.push(...findSubsequentFieldValueBindings(root, bodyNode, fieldsLocalName));
    }
    bindings.push(...findDerivedFieldValueBindings(root, bodyNode, fieldRootMatchers));
    const fieldValueBindings = bindings.filter((b) => b.kind === "fieldValue");
    const getContentListNames = importedLocalNames(root, (s) => /getContentList$/.test(s));
    const referenceCallNames = new Set([...getContentItemNames, ...getContentListNames]);
    const usagesByField = collectFieldUsages(root, bodyNode, fieldRootMatchers, fieldValueBindings);
    const fields = placeFields(root, bodyNode, usagesByField, schemaFieldNames, referenceCallNames);
    const componentRoots = contentIdBinding ? findFunctionJsxRoots(root, componentFn, contentIdBinding.declaredAtLine) : [];
    const listScopes = analyzeListScopes(root, bodyNode, componentFn.node, getContentListNames, referenceCallNames, schemaFieldNames);
    return {
        filePath,
        moduleName,
        bindingPattern,
        contentIdBinding,
        componentRoots,
        fields,
        listScopes,
        schemaFieldNames,
        rootCollection: root,
    };
}
export { j };
//# sourceMappingURL=analyze.js.map