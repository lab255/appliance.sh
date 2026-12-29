// For package.test.mjs: writes down what Node loads, in each of its threads.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const note = (what) => appendFileSync(process.env.LOADED, `${what}\n`);
registerHooks({
  resolve(name, context, next) {
    const found = next(name, context);
    if (found.url !== import.meta.url) note(found.url);
    return found;
  },
});
const { dlopen } = process;
process.dlopen = (module, file, ...rest) => {
  note(`native ${file}`);
  return dlopen.call(process, module, file, ...rest);
};
