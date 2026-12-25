// oxlint-disable import/default, import/no-named-as-default -- The build gives the text of a file.
import list from "./page/list.js?raw";
import main from "./page/main.js?raw";
import style from "./page/page.css?raw";
import html from "./page/page.html?raw";
import script from "./page/page.js?raw";
import panel from "./page/panel.js?raw";
import screen from "./page/screen.js?raw";
import tasks from "./page/tasks.js?raw";
import { serve } from "./server.mjs";

const scripts = { main, page: script, panel, screen, list, tasks };

export default {
  fetch: (request, env) => serve(request, env, { page: { html, style, scripts } }),
};
