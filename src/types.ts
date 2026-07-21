// ast-types NodePaths are untyped across jscodeshift's public API, so we deliberately
// use `any` for path references rather than fighting the ambient types.

export type BindingKind = "fieldsObject" | "fieldValue" | "contentID";

export interface FieldsObjectBinding {
	kind: "fieldsObject";
	localName: string;
}

export interface FieldValueBinding {
	kind: "fieldValue";
	localName: string;
	fieldName: string;
}

export interface ContentIdBinding {
	kind: "contentID";
	localName: string;
	/** Source text to place inside data-agility-component={...} */
	expression: string;
	/** Line the binding's declaring statement ends on - return statements before this line don't have it in scope. */
	declaredAtLine?: number;
}

export type Binding = FieldsObjectBinding | FieldValueBinding | ContentIdBinding;

export type BindingPattern =
	| "unloaded-getContentItem"
	| "loaded-module"
	| "dynamicPageItem"
	| "none";

export type RenderClass = "render" | "guard" | "indirect";

export interface FieldUsage {
	fieldName: string;
	renderClass: RenderClass;
	line: number;
	column: number;
	reason?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	path: any;
	/** True if this usage backs a JSX attribute (`href={field.url}`) rather than JSX child content (`{field.text}`). An attribute-only field doesn't compete with other fields for the same element's children, so it's safe to tag an element even when other fields render inside it. */
	isAttributeUsage?: boolean;
	/** For an "indirect" usage that's a call argument, the callee's name (e.g. "getContentList") - lets callers recognize a reference/config field without re-parsing `reason`. */
	indirectCalleeName?: string;
}

/** "not-decoratable": the field has no direct visual rendering of its own - e.g. it's a reference/config value (a getContentList `referenceName` or getContentItem `contentID`) that only powers a separately-tracked linked list or item. Distinct from "unresolved" so it doesn't read as a tool failure needing manual attention. */
export type PlacementStatus = "placed" | "unresolved" | "already-decorated" | "not-decoratable";

export interface FieldPlacement {
	fieldName: string;
	status: PlacementStatus;
	/** Usually one element; more than one when mutually-exclusive branches (e.g. a ternary) each get their own copy of the attribute. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	targetPaths?: any[];
	isHtml?: boolean;
	reason?: string;
	usages: FieldUsage[];
	knownField: boolean;
}

export interface ComponentRoot {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	path: any;
	alreadyDecorated: boolean;
}

/**
 * A `getContentList(...).items.map((item) => ...)` loop: each iteration renders its own
 * content item, with its own `data-agility-component` root and its own `fields` scope,
 * distinct from (and never merged with) the enclosing component's own fields. May nest -
 * a list item can itself map over another list.
 */
export interface ListScope {
	/** Human-readable label for the report, e.g. "blocks.map()". */
	label: string;
	/** Always a valid expression string to embed in data-agility-component={...}, e.g. "block.contentID". */
	contentIdExpression: string;
	componentRoots: ComponentRoot[];
	fields: FieldPlacement[];
	nestedLists: ListScope[];
}

export interface ComponentAnalysis {
	filePath: string;
	moduleName?: string;
	bindingPattern: BindingPattern;
	contentIdBinding?: ContentIdBinding;
	componentRoots: ComponentRoot[];
	fields: FieldPlacement[];
	listScopes?: ListScope[];
	schemaFieldNames: string[] | null;
	parseError?: string;
	/** The jscodeshift Collection the analysis paths were derived from - needed to print mutations back to source. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	rootCollection?: any;
}

export interface RegistryEntry {
	moduleName: string;
	filePath: string | null;
	importSource: string;
}
