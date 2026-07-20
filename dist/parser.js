import jscodeshift from "jscodeshift";
// jscodeshift ships a ready-made TSX parser preset (Babel + typescript+jsx plugins).
// eslint-disable-next-line @typescript-eslint/no-var-requires
import tsxParser from "jscodeshift/parser/tsx.js";
// jscodeshift's parser presets are factory functions that return the actual { parse } object.
export const j = jscodeshift.withParser(tsxParser());
//# sourceMappingURL=parser.js.map