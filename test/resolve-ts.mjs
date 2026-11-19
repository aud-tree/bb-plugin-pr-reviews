// Lets node's type stripping run the sources, whose relative imports name the
// `.js` files the bundler emits: a missing `./x.js` resolves to `./x.ts`.
import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      try {
        return await next(specifier, context);
      } catch (error) {
        if (error?.code !== "ERR_MODULE_NOT_FOUND" || !/^\\.\\.?\\//u.test(specifier) || !specifier.endsWith(".js")) throw error;
        return next(specifier.slice(0, -3) + ".ts", context);
      }
    }
  `)}`,
);
