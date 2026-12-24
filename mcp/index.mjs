import script from "./page/page.js?raw";
import style from "./page/page.css?raw";
import html from "./page/page.html?raw";
import { serve } from "./server.mjs";

const page = { html, script, style };

export default {
  fetch: (request, env) => serve(request, env, { page }),
};
