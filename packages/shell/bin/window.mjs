// The window's own process, started by appliance-shell.mjs with the module to
// run. `--check` builds the first window without showing it.

const { run } = await import('../.aluminium/packages/aluminium-node/index.js');
process.exit(await run(process.argv[2], { headless: process.argv[3] === '--check' }));
