import { list } from "./list.js";
import { page } from "./page.js";

const [, place, name] = /^\/(?:(task|profile)\/([^/]*))?/u.exec(window.location.pathname);
if (place) page(window, place, name);
else list(window);
