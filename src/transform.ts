import { j } from "./parser.js";
import type { ComponentAnalysis, ComponentRoot, FieldPlacement, ListScope } from "./types.js";

function buildBooleanAttribute(name: string) {
	return j.jsxAttribute(j.jsxIdentifier(name));
}

function buildStringAttribute(name: string, value: string) {
	return j.jsxAttribute(j.jsxIdentifier(name), j.stringLiteral(value));
}

/** `expressionSource` is arbitrary JS source text (e.g. "contentID" or "dynamicPageItem.contentID") - parse it as an expression rather than assuming a bare identifier. */
function buildExpressionAttribute(name: string, expressionSource: string) {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const statement = j(expressionSource).find(j.ExpressionStatement).get(0).node as any;
	return j.jsxAttribute(j.jsxIdentifier(name), j.jsxExpressionContainer(statement.expression));
}

function applyComponentRoots(roots: ComponentRoot[], contentIdExpression: string): number {
	let added = 0;
	for (const root of roots) {
		if (root.alreadyDecorated) continue;
		const openingElement = root.path.node.openingElement;
		openingElement.attributes.push(buildExpressionAttribute("data-agility-component", contentIdExpression));
		added++;
	}
	return added;
}

/**
 * A list item is never its own page module - it has no per-instance container of its
 * own - so it's tagged with `data-agility-nested-listitem` (the item's own contentID)
 * instead of `data-agility-component`. Web Studio resolves the item's ContentView from
 * this same contentID (the lookup already works for any content item, not just a
 * module's own) and appends the contentID again as a `listitem-` route segment. Also
 * strips a stale `data-agility-component` left by an older decoration pass, which would
 * otherwise keep routing clicks through the single-item route instead of the nested one.
 */
function applyNestedListItemRoots(roots: ComponentRoot[], itemContentIdExpression: string): number {
	let added = 0;
	for (const root of roots) {
		if (root.alreadyDecorated) continue;
		const openingElement = root.path.node.openingElement;
		openingElement.attributes = openingElement.attributes.filter(
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(a: any) => !(a.type === "JSXAttribute" && a.name?.name === "data-agility-component"),
		);
		openingElement.attributes.push(buildExpressionAttribute("data-agility-nested-listitem", itemContentIdExpression));
		added++;
	}
	return added;
}

function applyFieldPlacements(fields: FieldPlacement[]): number {
	let added = 0;
	for (const field of fields) {
		if (field.status !== "placed" || !field.targetPaths?.length) continue;
		for (const targetPath of field.targetPaths) {
			const openingElement = targetPath.node.openingElement;
			const alreadyHasField = openingElement.attributes.some(
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				(a: any) => a.type === "JSXAttribute" && a.name?.name === "data-agility-field",
			);
			if (alreadyHasField) continue;

			openingElement.attributes.push(buildStringAttribute("data-agility-field", field.fieldName));
			if (field.isHtml) {
				openingElement.attributes.push(buildBooleanAttribute("data-agility-html"));
			}
			added++;
		}
	}
	return added;
}

/** Recurses into nested list scopes (a list item may itself contain another list). */
function applyListScope(scope: ListScope): { componentAttributesAdded: number; fieldAttributesAdded: number } {
	let componentAttributesAdded = applyNestedListItemRoots(scope.componentRoots, scope.contentIdExpression);
	let fieldAttributesAdded = applyFieldPlacements(scope.fields);

	for (const nested of scope.nestedLists) {
		const counts = applyListScope(nested);
		componentAttributesAdded += counts.componentAttributesAdded;
		fieldAttributesAdded += counts.fieldAttributesAdded;
	}

	return { componentAttributesAdded, fieldAttributesAdded };
}

/**
 * Mutates the AST nodes referenced by `analysis` in place (adding data-agility-*
 * JSX attributes) and returns the count of attributes actually added.
 *
 * Safe to call multiple times on the same analysis - already-decorated fields and
 * component roots are skipped upstream in analyze.ts, so this is idempotent at the
 * file level as long as the file is re-analyzed between runs.
 */
export function applyDecorations(analysis: ComponentAnalysis): { componentAttributesAdded: number; fieldAttributesAdded: number } {
	let componentAttributesAdded = analysis.contentIdBinding ? applyComponentRoots(analysis.componentRoots, analysis.contentIdBinding.expression) : 0;
	let fieldAttributesAdded = applyFieldPlacements(analysis.fields);

	for (const scope of analysis.listScopes ?? []) {
		const counts = applyListScope(scope);
		componentAttributesAdded += counts.componentAttributesAdded;
		fieldAttributesAdded += counts.fieldAttributesAdded;
	}

	return { componentAttributesAdded, fieldAttributesAdded };
}

/**
 * Applies decorations to the analysis's own AST and prints it back to source.
 *
 * Deliberately calls toSource() with no print options. Passing explicit
 * tabWidth/useTabs (even to match the file's own style) causes recast to fall back
 * to reprinting the *entire* file with the generic printer instead of patching only
 * the touched nodes - confirmed by testing against this tool's own reference
 * fixture. The no-options default keeps recast's incremental patching intact, at
 * the cost of the reprinted attribute list on a touched tag sometimes using
 * recast's default (space-indented) style even in a tab-indented file - a cosmetic
 * gap, not a correctness one, and one `prettier --write` on the result erases.
 */
export function decorateSource(analysis: ComponentAnalysis): { source: string; componentAttributesAdded: number; fieldAttributesAdded: number } {
	const counts = applyDecorations(analysis);
	if (!analysis.rootCollection) return { source: "", ...counts };
	return { source: analysis.rootCollection.toSource(), ...counts };
}
