import { afterEach, describe, expect, it } from "vitest";
import { analyzeComponentFile } from "../src/analyze.js";
import { computeTotals, fieldCoveragePercent } from "../src/report.js";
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
const IMPORT_GET_CONTENT_LIST = `import { getContentList } from "lib/cms/getContentList"`;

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

	it("reports a defaulted field passed to a helper without counting its declaration as a use", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const { link: href = "/" } = fields
				const renderLink = (url) => <a href={url}>go</a>
				return <div>{renderLink(href)}</div>
			}
		`);

		const link = analysis.fields.find((f) => f.fieldName === "link");
		expect(link?.status).toBe("unresolved");
		expect(link?.usages).toHaveLength(1);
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

	it("does not mistake an object-literal property key for a usage of a same-named field-value binding", () => {
		// Regression test for a real bug found on a live site: `const { caseStudies } =
		// fields` destructures a field-value binding, but `{ caseStudies: someOtherThing }`
		// elsewhere in the file is just an unrelated object literal property named the same
		// - not a read of that variable at all. The bare-identifier usage scan used to treat
		// this coincidental name match as a genuine render usage, incorrectly placing
		// data-agility-field="caseStudies" on whatever element the object got spread onto,
		// even though the field's only *real* usage (as getContentList's referenceName)
		// should make it not-decoratable instead.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const { caseStudies, cTAbuttonText } = fields
				const lstCaseStudies = await getContentList({ referenceName: caseStudies.referencename, languageCode })
				const minCaseStudies = lstCaseStudies?.items ?? []
				return (
					<div id={\`\${contentID}\`}>
						<Client {...{ caseStudies: minCaseStudies, cTAbuttonText }} />
					</div>
				)
			}
		`);

		const caseStudiesField = analysis.fields.find((f) => f.fieldName === "caseStudies");
		expect(caseStudiesField?.status).toBe("not-decoratable");

		const cTAbuttonText = analysis.fields.find((f) => f.fieldName === "cTAbuttonText");
		expect(cTAbuttonText?.status).toBe("placed");
		expect(tagName(cTAbuttonText!.targetPaths![0])).toBe("Client");
	});

	it("marks a field not-decoratable when only ever used as a guard/condition", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const label = fields.imagePosition != "right" ? "left" : "right"
				return <div>{label}</div>
			}
		`);

		const imagePosition = analysis.fields.find((f) => f.fieldName === "imagePosition");
		expect(imagePosition?.status).toBe("not-decoratable");
	});

	it("marks a field not-decoratable when only ever used in an equality comparison assigned to a style/logic toggle", () => {
		// Regression test: `const darkMode = fields.darkMode === "true"` used only to drive
		// conditional className/style logic elsewhere - the comparison result is a boolean,
		// not the field's own value, so there's nothing to render or decorate.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const darkMode = fields.darkMode === "true"
				return <div className={darkMode ? "bg-gray-900" : ""}>{contentID}</div>
			}
		`);

		const darkMode = analysis.fields.find((f) => f.fieldName === "darkMode");
		expect(darkMode?.status).toBe("not-decoratable");
		expect(darkMode?.usages[0].reason).toMatch(/equality comparison/);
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

	it("places a field that has both an indirect usage and a genuine render usage elsewhere", () => {
		// Regression test: a field forwarded through a helper (e.g. building a derived
		// value) used to unconditionally win over a perfectly good render usage of the
		// same field elsewhere in the component, marking it unresolved when it should
		// have just been placed on the element that renders it directly.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const initial = fields.title.charAt(0).toUpperCase()
				return (
					<div>
						<span>{initial}</span>
						<h3>{fields.title}</h3>
					</div>
				)
			}
		`);

		const title = analysis.fields.find((f) => f.fieldName === "title");
		expect(title?.status).toBe("placed");
		expect(tagName(title!.targetPaths![0])).toBe("h3");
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

describe("list scopes (getContentList + .map())", () => {
	it("decorates fields accessed directly off the item's fields object, isolated from the component's own fields", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: fields.blocksRef.referencename })
				if (!lstBlocks) return null
				const blocks = lstBlocks.items
				return (
					<div id={\`\${contentID}\`}>
						<h1>{fields.title}</h1>
						{blocks.map((block) => (
							<Link href={block.fields.link.href} target={block.fields.link.target} key={block.contentID}>
								<h4>{block.fields.title}</h4>
							</Link>
						))}
					</div>
				)
			}
		`);

		// The component's own "title" field is unaffected by the list item's own "title" field sharing the same name.
		const topLevelTitle = analysis.fields.find((f) => f.fieldName === "title");
		expect(topLevelTitle?.status).toBe("placed");
		expect(tagName(topLevelTitle!.targetPaths![0])).toBe("h1");

		expect(analysis.listScopes).toHaveLength(1);
		const scope = analysis.listScopes![0];
		expect(scope.contentIdExpression).toBe("block.contentID");

		const link = scope.fields.find((f) => f.fieldName === "link");
		expect(link?.status).toBe("placed");
		expect(tagName(link!.targetPaths![0])).toBe("Link");

		const itemTitle = scope.fields.find((f) => f.fieldName === "title");
		expect(itemTitle?.status).toBe("placed");
		expect(tagName(itemTitle!.targetPaths![0])).toBe("h4");
	});

	it("places a link field via its own href/target attributes even though it also wraps other fields as children", () => {
		// Regression guard: the swallow check (from the ternary-branch fix) must not treat
		// this as "link's ancestor also contains title/image" and bail to unresolved - link
		// only ever backs Link's attributes, so it doesn't compete with title/image at all.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: "blocks" })
				if (!lstBlocks) return null
				const blocks = lstBlocks.items
				return (
					<div id={\`\${contentID}\`}>
						{blocks.map((block) => (
							<Link href={block.fields.link.href} target={block.fields.link.target} key={block.contentID}>
								{block.fields.image && <img src={block.fields.image.url} />}
								<h4>{block.fields.title}</h4>
							</Link>
						))}
					</div>
				)
			}
		`);

		const scope = analysis.listScopes![0];
		const link = scope.fields.find((f) => f.fieldName === "link");
		expect(link?.status).toBe("placed");
		expect(tagName(link!.targetPaths![0])).toBe("Link");
	});

	it("supports an intermediate variable bound to the list's .items (with a TS 'as' cast)", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: "blocks" })
				if (!lstBlocks || lstBlocks.items.length === 0) return null
				const blocks = lstBlocks.items as any[]
				return (
					<div id={\`\${contentID}\`}>
						{blocks.map((block) => (
							<div key={block.contentID}>
								<h4>{block.fields.title}</h4>
							</div>
						))}
					</div>
				)
			}
		`);

		const scope = analysis.listScopes![0];
		expect(scope.fields.find((f) => f.fieldName === "title")?.status).toBe("placed");
	});

	it("recurses into a list nested inside another list's item, keeping each scope's fields isolated", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstCategories = await getContentList({ languageCode, referenceName: "categories" })
				if (!lstCategories) return null
				const categories = lstCategories.items

				const categoryBlocks = await Promise.all(categories.map(async (category) => {
					const lstSubItems = await getContentList({ languageCode, referenceName: category.fields.itemsRef.referencename })
					const subs = lstSubItems.items
					return (
						<div key={category.contentID}>
							<h2>{category.fields.name}</h2>
							{subs.map((sub) => (
								<div key={sub.contentID}>
									<h3>{sub.fields.name}</h3>
								</div>
							))}
						</div>
					)
				}))

				return <div id={\`\${contentID}\`}>{categoryBlocks}</div>
			}
		`);

		expect(analysis.listScopes).toHaveLength(1);
		const outer = analysis.listScopes![0];
		expect(outer.contentIdExpression).toBe("category.contentID");
		expect(outer.fields.find((f) => f.fieldName === "name")?.status).toBe("placed");

		expect(outer.nestedLists).toHaveLength(1);
		const inner = outer.nestedLists[0];
		expect(inner.contentIdExpression).toBe("sub.contentID");
		// The inner list's own "name" field must resolve independently of the outer one's -
		// neither should see the other's usages or targets.
		const innerName = inner.fields.find((f) => f.fieldName === "name");
		expect(innerName?.status).toBe("placed");
		expect(tagName(innerName!.targetPaths![0])).toBe("h3");
		const outerName = outer.fields.find((f) => f.fieldName === "name");
		expect(tagName(outerName!.targetPaths![0])).toBe("h2");
	});

	it("recognizes an already-decorated list item root and field instead of re-placing them", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: "blocks" })
				if (!lstBlocks) return null
				const blocks = lstBlocks.items
				return (
					<div id={\`\${contentID}\`}>
						{blocks.map((block) => (
							<div key={block.contentID} data-agility-nested-listitem={block.contentID}>
								<h4 data-agility-field="title">{block.fields.title}</h4>
							</div>
						))}
					</div>
				)
			}
		`);

		const scope = analysis.listScopes![0];
		expect(scope.componentRoots[0].alreadyDecorated).toBe(true);
		expect(scope.fields.find((f) => f.fieldName === "title")?.status).toBe("already-decorated");
	});

	it("finds the getContentList call behind a ternary guard (optional reference name)", () => {
		// Regression test: `fields.testimonials?.referencename ? await getContentList(...) : null`
		// used to be invisible to list-scope detection entirely, since the VariableDeclarator's
		// init is a ConditionalExpression, not a bare (possibly awaited) CallExpression.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstTestimonials = fields.testimonials?.referencename
					? await getContentList({ referenceName: fields.testimonials.referencename, languageCode, take: 10 })
					: null
				if (!lstTestimonials || lstTestimonials.items.length === 0) return null
				const testimonials = lstTestimonials.items as any[]
				return (
					<div id={\`\${contentID}\`}>
						{testimonials.map((t) => (
							<div key={t.contentID}>
								<p>{t.fields.quote}</p>
							</div>
						))}
					</div>
				)
			}
		`);

		expect(analysis.listScopes).toHaveLength(1);
		const scope = analysis.listScopes![0];
		const quote = scope.fields.find((f) => f.fieldName === "quote");
		expect(quote?.status).toBe("placed");
		expect(tagName(quote!.targetPaths![0])).toBe("p");
	});
});

describe("reference/config fields", () => {
	it("marks a getContentList referenceName field not-decoratable instead of unresolved", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: fields.blocksRef.referencename })
				if (!lstBlocks) return null
				const blocks = lstBlocks.items
				return (
					<div id={\`\${contentID}\`}>
						{blocks.map((block) => <div key={block.contentID}><h4>{block.fields.title}</h4></div>)}
					</div>
				)
			}
		`);

		const blocksRef = analysis.fields.find((f) => f.fieldName === "blocksRef");
		expect(blocksRef?.status).toBe("not-decoratable");
		expect(blocksRef?.reason).toMatch(/getContentList/);
		expect(analysis.fields.some((f) => f.status === "unresolved")).toBe(false);
	});

	it("marks a getContentItem contentID field not-decoratable instead of unresolved", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const linked = await getContentItem({ contentID: fields.linkedItem.contentid, languageCode })
				return <div id={\`\${contentID}\`}>{linked?.fields.title}</div>
			}
		`);

		const linkedItem = analysis.fields.find((f) => f.fieldName === "linkedItem");
		expect(linkedItem?.status).toBe("not-decoratable");
		expect(linkedItem?.reason).toMatch(/getContentItem/);
	});

	it("does not mark a field not-decoratable when passed to an unrelated function", () => {
		// Regression guard: only getContentList/getContentItem callees qualify - a call to
		// some other helper (shuffle, sampleSize, ...) must still read as a real gap.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const shuffled = shuffle(fields.items)
				return <div id={\`\${contentID}\`}>{shuffled.map((x) => x)}</div>
			}
		`);

		const items = analysis.fields.find((f) => f.fieldName === "items");
		expect(items?.status).toBe("unresolved");
	});

	it("excludes not-decoratable fields from the coverage/untagged percentages", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstBlocks = await getContentList({ languageCode, referenceName: fields.blocksRef.referencename })
				if (!lstBlocks) return null
				const blocks = lstBlocks.items
				return <div id={\`\${contentID}\`}>{blocks.map((block) => <div key={block.contentID}><h4>{block.fields.title}</h4></div>)}</div>
			}
		`);

		const totals = computeTotals([analysis]);
		expect(totals.fieldsNotDecoratable).toBe(1);
		expect(totals.fieldsUnresolved).toBe(0);
		expect(fieldCoveragePercent(totals)).toBe(100);
	});

	it("prefers the getContentList/getContentItem reason when a field has multiple indirect usages", () => {
		// Regression test: a config field can be forwarded to getContentList in more than
		// one indirect way (e.g. once directly as referenceName, once routed through an
		// intermediate filter object) - whichever qualifies it as a reference field must win
		// over a generic "no containing JSX element found" reason, regardless of which
		// indirect usage the source happens to declare first.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const f = { operator: "in", value: \`"\${fields.caseStudies.sortids}"\` }
				const lstCaseStudies = await getContentList({ referenceName: fields.caseStudies.referencename, filters: [f] })
				return <div id={\`\${contentID}\`}>{lstCaseStudies?.items.length}</div>
			}
		`);

		const caseStudies = analysis.fields.find((f) => f.fieldName === "caseStudies");
		expect(caseStudies?.status).toBe("not-decoratable");
		expect(caseStudies?.reason).toMatch(/getContentList/);
	});
});

describe("conflicting existing data-agility-field", () => {
	it("leaves a field unresolved, not falsely placed, when its target already carries a different field's attribute", () => {
		// Regression test: a real-world copy-paste mistake - `data-agility-field="splashImage"`
		// left over on the element that actually renders `featuredImage`. Reporting this as
		// "placed" would be a lie: applyFieldPlacements refuses to add a second, conflicting
		// data-agility-field to the same element, so the field can never actually get
		// decorated, and every run would re-report it as freshly placed forever.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`}>
						<img src={fields.featuredImage.url} data-agility-field="splashImage" />
					</div>
				)
			}
		`);

		const featuredImage = analysis.fields.find((f) => f.fieldName === "featuredImage");
		expect(featuredImage?.status).toBe("unresolved");
		expect(featuredImage?.reason).toMatch(/already carries data-agility-field="splashImage"/);
	});

	it("still places the field normally when the existing attribute already matches its own name", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`}>
						<img src={fields.featuredImage.url} data-agility-field="featuredImage" />
					</div>
				)
			}
		`);

		const featuredImage = analysis.fields.find((f) => f.fieldName === "featuredImage");
		expect(featuredImage?.status).toBe("already-decorated");
	});
});

describe("two different fields resolving to the same target", () => {
	it("leaves the second field unresolved instead of falsely placing both when two fields share one target element", () => {
		// Regression test for a real bug found on a live site: two entirely different,
		// genuinely-used fields (both spread as props onto one client component) both
		// resolve their render target to the *same* JSX element. Since only one
		// data-agility-field attribute can live on one element, marking both "placed" was a
		// lie - applyFieldPlacements silently no-ops the second one, so every run would
		// re-report it as freshly placed forever, exactly like the pre-existing-attribute
		// conflict case, just discovered from within the same analysis pass instead of
		// against something already on disk.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`}>
						<Client {...{ group1Title: fields.group1Title, group2Title: fields.group2Title }} />
					</div>
				)
			}
		`);

		const group1Title = analysis.fields.find((f) => f.fieldName === "group1Title");
		expect(group1Title?.status).toBe("placed");
		expect(tagName(group1Title!.targetPaths![0])).toBe("Client");

		const group2Title = analysis.fields.find((f) => f.fieldName === "group2Title");
		expect(group2Title?.status).toBe("unresolved");
		expect(group2Title?.reason).toMatch(/also claimed by field "group1Title"/);
	});

	it("does not falsely flag a collision when two fields resolve to different elements", () => {
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`}>
						<h1>{fields.title}</h1>
						<p>{fields.description}</p>
					</div>
				)
			}
		`);

		expect(analysis.fields.find((f) => f.fieldName === "title")?.status).toBe("placed");
		expect(analysis.fields.find((f) => f.fieldName === "description")?.status).toBe("placed");
	});

	it("still places a branch-split field on its clean target when only one of its several targets conflicts", () => {
		// Regression test for a real bug found on a live site (SplitHero.tsx): `heading`
		// branch-splits onto two targets - <CyclingHeading> and <h1> - because it renders
		// via a cycling-words component in one branch and a plain heading in the other.
		// Once <CyclingHeading> also picks up a genuinely different field (an array of
		// "highlighted heading" words spread onto the same element as a separate prop),
		// that ONE target conflicts - but the OTHER target (<h1>) has no conflict at all
		// and must still get decorated. Treating the whole field as unresolved just
		// because one of several independent targets is blocked was throwing away a
		// perfectly good placement.
		const analysis = analyze(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return (
					<div id={\`\${contentID}\`}>
						{fields.cond ? (
							<CyclingHeading words={fields.words} heading={fields.heading} data-agility-field="words" />
						) : (
							<h1>{fields.heading}</h1>
						)}
					</div>
				)
			}
		`);

		const heading = analysis.fields.find((f) => f.fieldName === "heading");
		expect(heading?.status).toBe("placed");
		expect(heading!.targetPaths).toHaveLength(1);
		expect(tagName(heading!.targetPaths![0])).toBe("h1");
	});
});
