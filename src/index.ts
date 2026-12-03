// Entry point of the Cloudflare Worker.
import type {Env} from "./env.ts";
import {handle} from "./handle.ts";
import app from "./pages/app.html";
import login from "./pages/login.html";
import setup from "./pages/setup.html";
import denied from "./pages/denied.html";

const pages = {app, login, setup, denied};

export default {
  fetch: (request: Request, env: Env) => handle(request, env, pages),
} satisfies ExportedHandler<Env>;
