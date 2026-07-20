import { describe, expect, it } from "vitest";
import { verifyDiffDiscipline } from "../src/verify.js";

const original = `
function Heading({ fields }) {
	return (
		<div className="wrapper">
			<h1 className="title">{fields.title}</h1>
		</div>
	)
}
`;

describe("verifyDiffDiscipline", () => {
	it("passes when the source is unchanged", () => {
		expect(verifyDiffDiscipline(original, original).ok).toBe(true);
	});

	it("passes when only data-agility-* attributes were added", () => {
		const edited = `
function Heading({ fields }) {
	return (
		<div className="wrapper" data-agility-component={contentID}>
			<h1 className="title" data-agility-field="title">{fields.title}</h1>
		</div>
	)
}
`;
		expect(verifyDiffDiscipline(original, edited).ok).toBe(true);
	});

	it("tolerates whitespace-only reformatting of JSX text (recast's reprint of a touched attribute list)", () => {
		const edited = `
function Heading({ fields }) {
	return (
		<div
			className="wrapper"
			data-agility-component={contentID}>
			<h1
				className="title"
				data-agility-field="title">
				{fields.title}
			</h1>
		</div>
	)
}
`;
		expect(verifyDiffDiscipline(original, edited).ok).toBe(true);
	});

	it("fails when a non-agility attribute is added", () => {
		const edited = `
function Heading({ fields }) {
	return (
		<div className="wrapper" data-testid="oops">
			<h1 className="title">{fields.title}</h1>
		</div>
	)
}
`;
		expect(verifyDiffDiscipline(original, edited).ok).toBe(false);
	});

	it("fails when rendered text content actually changes", () => {
		const edited = `
function Heading({ fields }) {
	return (
		<div className="wrapper">
			<h1 className="title">{fields.subtitle}</h1>
		</div>
	)
}
`;
		expect(verifyDiffDiscipline(original, edited).ok).toBe(false);
	});

	it("fails when a JSX element is removed", () => {
		const edited = `
function Heading({ fields }) {
	return (
		<div className="wrapper" />
	)
}
`;
		expect(verifyDiffDiscipline(original, edited).ok).toBe(false);
	});
});
