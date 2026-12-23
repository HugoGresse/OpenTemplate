# Dependency patches

Applied by `bun install` through `patchedDependencies` in `package.json`.

## ultrahtml@1.6.0

`satori-html` parses HTML with `ultrahtml`, whose CSS selector parser rebuilds a regular
expression from `RegExp.prototype.source` and looks for the character `¶` in it. Node (V8)
returns that character as is; Bun (JavaScriptCore) returns it escaped as `\u00B6`. On Bun the
lookup misses, every selector with a functional pseudo-class (`:not()`, `:is()`,
`:nth-child()`…) fails to parse, and every Satori render ends in a 500.

The patch changes one expression in `dist/selector.js` so that both spellings match. The
file is minified on a single line, hence the size of the diff.

`test/integration/render-satori.test.ts` renders through this code: without the patch, ten
of its tests fail. Drop the patch once `ultrahtml` or Bun no longer needs it; a new
`ultrahtml` version makes `bun install` report the patch as unused.
