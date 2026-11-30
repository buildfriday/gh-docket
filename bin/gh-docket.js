#!/usr/bin/env node
// The installed command. node:sqlite is experimental in Node 22 and announces it on every run; this quiets
// that one warning and no other, then runs the bundle.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
  if (type === 'ExperimentalWarning' && /sqlite/i.test(String(warning?.message ?? warning))) return;
  return emitWarning.call(this, warning, ...rest);
};
const { main } = await import('../dist/gh-docket.mjs');
process.exitCode = await main(process.argv.slice(2));
