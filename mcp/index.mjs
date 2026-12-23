import { serve } from "./server.mjs";

export default {
  fetch: (request, env) => serve(request, env),
};
