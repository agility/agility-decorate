// No dependency for this - a handful of ANSI codes covers it. Respects NO_COLOR
// (https://no-color.org) and disables automatically when stdout isn't a TTY (e.g.
// piped to a file or CI log capture), so output stays plain text there.
const enabled = process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0" ? true : !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
function wrap(open, close = 39) {
    return (text) => (enabled ? `[${open}m${text}[${close}m` : text);
}
export const c = {
    bold: (text) => (enabled ? `[1m${text}[22m` : text),
    dim: (text) => (enabled ? `[2m${text}[22m` : text),
    red: wrap(31),
    green: wrap(32),
    yellow: wrap(33),
    cyan: wrap(36),
    gray: wrap(90),
};
//# sourceMappingURL=colors.js.map