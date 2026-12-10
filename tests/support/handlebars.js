import Handlebars from "handlebars";

/**
 * A Handlebars instance with the Foundry helpers the module's templates use, to render a real
 * template in a test: `localize` (with hash arguments, through game.i18n) and `eq`.
 */
export function createHandlebars() {
  const hbs = Handlebars.create();
  hbs.registerHelper("localize", (key, options) => {
    const data = options?.hash ?? {};
    return Object.keys(data).length ? game.i18n.format(key, data) : game.i18n.localize(key);
  });
  hbs.registerHelper("eq", (a, b) => a === b);
  return hbs;
}
