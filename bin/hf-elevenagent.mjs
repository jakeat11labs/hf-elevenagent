#!/usr/bin/env node
if (Number(process.versions.node.split(".")[0]) < 22) {
  process.stdout.write("hf-elevenagent needs Node 22 or newer (brew install node).\n");
  process.exit(127);
}
const { main } = await import("../src/cli.mjs");
main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (e) => { process.stdout.write(`hf-elevenagent failed: ${e.stack || e.message}\n`); process.exit(1); },
);
