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
