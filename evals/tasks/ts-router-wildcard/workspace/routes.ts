import { Router } from "./src/router.ts";
export const routes = new Router();
routes.add("/assets/:id", "asset");
