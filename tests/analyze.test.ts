import { afterEach, describe, expect, it } from "vitest";
import { analyzeComponentFile } from "../src/analyze.js";
import { writeTempComponent } from "./test-utils.js";

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
});

function analyze(source: string) {
	const temp = writeTempComponent(source);
	cleanup = temp.cleanup;
	return analyzeComponentFile(temp.filePath, "TestModule");
}

function tagName(path: any): string {
	return path.node.openingElement.name.name;
}

function attrValue(path: any, attrName: string): string | undefined {
	const attr = path.node.openingElement.attributes.find((a: any) => a.name?.name === attrName);
	return attr?.value?.value;
}

// getContentItem must be resolved through a real import - the detector matches the call
// by its imported local name, not by literal text - so every snippet using it needs this.
const IMPORT_GET_CONTENT_ITEM = `import { getContentItem } from "lib/cms/getContentItem"`;

describe("unloaded-getContentItem pattern", () => {
	it("detects the pattern and places a directly-rendered field", () => {
		const analysis = analyze(`
			import { UnloadedModuleProps } from "@agility/nextjs"
			import { getContentItem } from "lib/cms/getContentItem"

			const Heading = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				return (
					<div data-testid="root">
						<h1>{fields.title}</h1>
					</div>
				)
			}
			export default Heading
		`);

		expect(analysis.parseError).toBeUndefined();
		expect(analysis.bindingPattern).toBe("unloaded-getContentItem");
		expect(analysis.contentIdBinding?.localName).toBe("contentID");
		expect(analysis.componentRoots).toHaveLength(1);

		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("placed");
		expect(tagName(title!.targetPaths![0])).toBe("h1");
	});

	it("does not mistake the fields/contentID container names for field values", () => {
		// This is the shorthand-destructure bug: `{ fields, contentID }` must not itself
		// produce a bogus "fields" or "contentID" field usage.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div><h1>{fields.title}</h1></div>
			}
		`);

		expect(analysis.fields.map((f) => f.fieldName)).not.toContain("fields");
		expect(analysis.fields.map((f) => f.fieldName)).not.toContain("contentID");
	});

	it("detects the pattern when fields/contentID are destructured later from an intermediate variable", () => {
		// Common shape when the caller needs to null-check the whole result first:
		// `const result = await getContentItem(...)`, `if (!result) return null`, *then*
		// `const {fields, contentID} = result`. The direct single-statement destructure
		// isn't the only valid shape.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const componentItem = await getContentItem({ contentID: module.contentid })
				if (!componentItem) return null
				const { fields, contentID } = componentItem
				return <div><h1>{fields.title}</h1></div>
			}
		`);

		expect(analysis.bindingPattern).toBe("unloaded-getContentItem");
		expect(analysis.contentIdBinding?.localName).toBe("contentID");

		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("placed");
		expect(tagName(title!.targetPaths![0])).toBe("h1");
	});

	it("tracks fields destructured individually out of the fields object in a later statement", () => {
		// `const { title } = fields` used as a bare identifier afterwards, rather than
		// referencing `fields.title` directly.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const { title, description } = fields
				return (
					<div>
						<h1>{title}</h1>
						<p>{description}</p>
					</div>
				)
			}
		`);

		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("placed");
		expect(tagName(title!.targetPaths![0])).toBe("h1");

		const description = analysis.fields.find((f) => f.fieldName === "description");
		expect(description?.status).toBe("placed");
		expect(tagName(description!.targetPaths![0])).toBe("p");
	});
});

describe("dynamicPageItem pattern", () => {
	it("detects the pattern, places fields, and excludes an early-return guard from component roots", () => {
		const analysis = analyze(`
			const PostDetails = async ({ dynamicPageItem }: UnloadedModuleProps) => {
				if (!dynamicPageItem) {
					return <div>Not found</div>
				}
				const post = dynamicPageItem.fields
				const contentID = dynamicPageItem.contentID
				return (
					<div className="outer-root">
						<h1>{post.title}</h1>
					</div>
				)
			}
		`);

		expect(analysis.bindingPattern).toBe("dynamicPageItem");
		// Only the second return is a valid root - contentID isn't declared yet at the first.
		expect(analysis.componentRoots).toHaveLength(1);
		expect(attrValue(analysis.componentRoots[0].path, "className")).toBe("outer-root");

		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("placed");
	});
});

describe("field usage classification", () => {
	it("treats a guard reference as not-rendered but the inner usage as placeable", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div>
						{fields.tagline && (
							<div>{fields.tagline}</div>
						)}
					</div>
				)
			}
		`);

		const tagline = analysis.fields.find((f) => f.fieldName === "tagline");
		expect(tagline?.status).toBe("placed");
	});

	it("marks a field unresolved when only ever used as a guard/condition", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const label = fields.imagePosition != "right" ? "left" : "right"
				return <div>{label}</div>
			}
		`);

		const imagePosition = analysis.fields.find((f) => f.fieldName === "imagePosition");
		expect(imagePosition?.status).toBe("unresolved");
	});

	it("marks a field unresolved when its value is forwarded through a helper function", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const renderLink = (href) => <a href={href}>go</a>
				return <div>{fields.link && renderLink(fields.link.href)}</div>
			}
		`);

		const link = analysis.fields.find((f) => f.fieldName === "link");
		expect(link?.status).toBe("unresolved");
		expect(link?.reason).toMatch(/renderLink/);
	});

	it("recognizes renderHTML as a passthrough and flags the field as html", () => {
		const analysis = analyze(`
			import { renderHTML } from "@agility/nextjs"
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div dangerouslySetInnerHTML={renderHTML(fields.body)} />
			}
		`);

		const body = analysis.fields.find((f) => f.fieldName === "body");
		expect(body?.status).toBe("placed");
		expect(body?.isHtml).toBe(true);
	});

	it("recognizes any render*-named helper as a passthrough when its result lands in a JSX attribute", () => {
		// Site-local wrappers around the SDK's renderHTML (renderHTMLCustom, renderRichText,
		// ...) should be trusted the same way, as long as they're used the same way renderHTML
		// is - directly as an attribute's value, not spliced into a JSX child.
		const analysis = analyze(`
			import { renderHTMLCustom } from "lib/utils/renderHtmlCustom"
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div dangerouslySetInnerHTML={renderHTMLCustom(fields.description)} />
			}
		`);

		const description = analysis.fields.find((f) => f.fieldName === "description");
		expect(description?.status).toBe("placed");
		expect(description?.isHtml).toBe(true);
	});

	it("does not treat a render*-named helper as a passthrough when it's used as a JSX child, not an attribute value", () => {
		// Regression guard: matching by name prefix alone would wrongly treat renderLink
		// (which returns its own <a> element as a JSX child) the same as renderHTML.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const renderLink = (href) => <a href={href}>go</a>
				return <div>{fields.link && renderLink(fields.link.href)}</div>
			}
		`);

		const link = analysis.fields.find((f) => f.fieldName === "link");
		expect(link?.status).toBe("unresolved");
		expect(link?.reason).toMatch(/renderLink/);
	});

	it("places a field used in mutually-exclusive ternary branches on each branch's own element", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div className="wrapper">
						{fields.cond ? (
							<span>{fields.image}</span>
						) : (
							<em>{fields.image}</em>
						)}
					</div>
				)
			}
		`);

		const image = analysis.fields.find((f) => f.fieldName === "image");
		expect(image?.status).toBe("placed");
		expect(image!.targetPaths).toHaveLength(2);
		expect(image!.targetPaths!.map(tagName).sort()).toEqual(["em", "span"]);
	});

	it("places a field used in mutually-exclusive ternary branches even when a sibling field sits alongside them", () => {
		// Regression test: this exact shape (same field, two branches of one component's
		// worth of ternary, unrelated sibling field alongside) used to get merged onto the
		// wrapping <div>, which also contains the sibling <p> - editing "heading" in Web
		// Studio would then wipe out the description's DOM too.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div className="wrapper">
						{fields.cond ? (
							<Fancy heading={fields.heading} />
						) : (
							<h1>{fields.heading}</h1>
						)}
						<p>{fields.description}</p>
					</div>
				)
			}
		`);

		const heading = analysis.fields.find((f) => f.fieldName === "heading");
		expect(heading?.status).toBe("placed");
		expect(heading!.targetPaths).toHaveLength(2);
		expect(heading!.targetPaths!.map(tagName).sort()).toEqual(["Fancy", "h1"]);

		const description = analysis.fields.find((f) => f.fieldName === "description");
		expect(description?.status).toBe("placed");
		expect(tagName(description!.targetPaths![0])).toBe("p");
	});

	it("leaves a field unresolved when its two unconditional render sites share an ancestor that also wraps a sibling field", () => {
		// Unlike the ternary cases above, these two usages aren't mutually exclusive -
		// both render every time - so there's no safe way to avoid merging onto a shared
		// ancestor, and that ancestor also contains the sibling `description` field.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div className="wrapper">
						<span>{fields.heading}</span>
						<em>{fields.heading}</em>
						<p>{fields.description}</p>
					</div>
				)
			}
		`);

		const heading = analysis.fields.find((f) => f.fieldName === "heading");
		expect(heading?.status).toBe("unresolved");
		expect(heading?.reason).toMatch(/wraps another field/);

		const description = analysis.fields.find((f) => f.fieldName === "description");
		expect(description?.status).toBe("placed");
		expect(tagName(description!.targetPaths![0])).toBe("p");
	});
});

describe("component root detection", () => {
	it("ignores return statements belonging to a nested helper function", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const helper = () => {
					return <span className="helper-span">helper</span>
				}
				return <div className="outer-root">{helper()}</div>
			}
		`);

		expect(analysis.componentRoots).toHaveLength(1);
		expect(attrValue(analysis.componentRoots[0].path, "className")).toBe("outer-root");
	});
});

describe("idempotency", () => {
	it("recognizes an already-decorated root and field instead of re-placing them", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div data-agility-component={contentID}>
						<h1 data-agility-field="title">{fields.title}</h1>
					</div>
				)
			}
		`);

		expect(analysis.componentRoots[0].alreadyDecorated).toBe(true);
		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("already-decorated");
	});
});
