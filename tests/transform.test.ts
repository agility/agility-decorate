import { afterEach, describe, expect, it } from "vitest";
import { analyzeComponentFile } from "../src/analyze.js";
import { decorateSource } from "../src/transform.js";
import { writeTempComponent } from "./test-utils.js";

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
});

function decorate(source: string) {
	const temp = writeTempComponent(source);
	cleanup = temp.cleanup;
	const analysis = analyzeComponentFile(temp.filePath, "TestModule");
	return decorateSource(analysis).source;
}

const IMPORT_GET_CONTENT_ITEM = `import { getContentItem } from "lib/cms/getContentItem"`;
const IMPORT_GET_CONTENT_LIST = `import { getContentList } from "lib/cms/getContentList"`;

describe("decorateSource", () => {
	it("decorates defaulted locals with the original field names", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				const { filterLabel = "All", title: heading = fallback } = fields
				return <div><h1>{heading}</h1><p>{filterLabel}</p></div>
			}
		`);

		expect(output).toContain('<h1 data-agility-field="title">');
		expect(output).toContain('<p data-agility-field="filterLabel">');
		expect(output).not.toContain('data-agility-field="fallback"');
	});

	it("tracks a defaulted alias inside a nested fields pattern", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields: { title: heading = "Untitled" }, contentID } = await getContentItem({ contentID: module.contentid })
				return <div><h1>{heading}</h1></div>
			}
		`);

		expect(output).toContain('<h1 data-agility-field="title">');
	});

	it("writes data-agility-field as a quoted string literal, not an identifier reference", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div><h1>{fields.title}</h1></div>
			}
		`);

		// Regression test: this used to emit data-agility-field={title}, referencing a
		// nonexistent variable, instead of the string literal "title".
		expect(output).toContain('data-agility-field="title"');
		expect(output).not.toContain("data-agility-field={title}");
	});

	it("writes data-agility-component as an expression referencing the contentID binding", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div><h1>{fields.title}</h1></div>
			}
		`);

		expect(output).toContain("data-agility-component={contentID}");
	});

	it("writes data-agility-html as a bare boolean attribute", () => {
		const output = decorate(`
			import { renderHTML } from "@agility/nextjs"
			${IMPORT_GET_CONTENT_ITEM}
			const X = async ({ module }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid })
				return <div dangerouslySetInnerHTML={renderHTML(fields.body)} />
			}
		`);

		expect(output).toMatch(/data-agility-html(?!=)/);
	});

	it("resolves a dotted contentID expression (no intermediate local variable)", () => {
		const output = decorate(`
			const X = async ({ dynamicPageItem }: UnloadedModuleProps) => {
				const post = dynamicPageItem.fields
				return <div><h1>{post.title}</h1></div>
			}
		`);

		expect(output).toContain("data-agility-component={dynamicPageItem.contentID}");
	});

	it("writes data-agility-nested-listitem on a list item root, not data-agility-component", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstLogos = await getContentList({ referenceName: fields.logos.referencename, languageCode })
				const logos = lstLogos.items
				return (
					<div data-agility-component={contentID}>
						{logos.map((item) => (
							<div key={item.contentID}>{item.fields.name}</div>
						))}
					</div>
				)
			}
		`);

		expect(output).toContain("data-agility-nested-listitem={item.contentID}");
		expect(output).not.toMatch(/<div key=\{item\.contentID\} data-agility-component/);
	});

	it("replaces a stale data-agility-component on a list item root with data-agility-nested-listitem", () => {
		const output = decorate(`
			${IMPORT_GET_CONTENT_ITEM}
			${IMPORT_GET_CONTENT_LIST}
			const X = async ({ module, languageCode }: UnloadedModuleProps) => {
				const { fields, contentID } = await getContentItem({ contentID: module.contentid, languageCode })
				const lstLogos = await getContentList({ referenceName: fields.logos.referencename, languageCode })
				const logos = lstLogos.items
				return (
					<div data-agility-component={contentID}>
						{logos.map((item) => (
							<div key={item.contentID} data-agility-component={item.contentID}>{item.fields.name}</div>
						))}
					</div>
				)
			}
		`);

		// Regression test: a list item can never be its own page module, so a plain
		// data-agility-component left by an older decoration pass must be migrated away,
		// not left alongside data-agility-nested-listitem (which would leave Web Studio
		// routing clicks through the broken single-item route instead of the nested one).
		expect(output).not.toContain("data-agility-component={item.contentID}");
		expect(output).toContain("data-agility-nested-listitem={item.contentID}");
	});
});
