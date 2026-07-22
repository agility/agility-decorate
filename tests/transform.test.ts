import { afterEach, describe, expect, it } from "vitest";
import { analyzeComponentFile } from "../src/analyze.js";
import { clearSource, decorateSource } from "../src/transform.js";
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

describe("decorateSource", () => {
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
});

describe("clearSource", () => {
	it("removes a data-agility-component expression attribute", () => {
		const { source, attributesRemoved } = clearSource(`
			const X = () => <div data-agility-component={contentID}><h1>{fields.title}</h1></div>
		`);

		expect(source).not.toContain("data-agility-component");
		expect(attributesRemoved).toBe(1);
	});

	it("removes a data-agility-field string attribute", () => {
		const { source, attributesRemoved } = clearSource(`
			const X = () => <div><h1 data-agility-field="title">{fields.title}</h1></div>
		`);

		expect(source).not.toContain("data-agility-field");
		expect(attributesRemoved).toBe(1);
	});

	it("removes a bare boolean data-agility-html attribute", () => {
		const { source, attributesRemoved } = clearSource(`
			const X = () => <div data-agility-field="body" data-agility-html dangerouslySetInnerHTML={renderHTML(fields.body)} />
		`);

		expect(source).not.toContain("data-agility-html");
		expect(source).not.toContain("data-agility-field");
		expect(attributesRemoved).toBe(2);
	});

	it("removes a data-agility-nested-listitem attribute", () => {
		const { source, attributesRemoved } = clearSource(`
			const X = () => <div data-agility-nested-listitem={item.contentID}>{item.fields.name}</div>
		`);

		expect(source).not.toContain("data-agility-nested-listitem");
		expect(attributesRemoved).toBe(1);
	});

	it("leaves non-agility attributes untouched", () => {
		const { source, attributesRemoved } = clearSource(`
			const X = () => <div className="wrapper" data-agility-component={contentID} id="hero"><h1>{fields.title}</h1></div>
		`);

		expect(source).toContain('className="wrapper"');
		expect(source).toContain('id="hero"');
		expect(attributesRemoved).toBe(1);
	});

	it("is a no-op and returns the original source unchanged when nothing is decorated", () => {
		const original = `
			const X = () => <div className="wrapper"><h1>{fields.title}</h1></div>
		`;
		const { source, attributesRemoved } = clearSource(original);

		expect(source).toBe(original);
		expect(attributesRemoved).toBe(0);
	});
});
