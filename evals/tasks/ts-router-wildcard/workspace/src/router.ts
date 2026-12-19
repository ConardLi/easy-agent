type Match = { name: string; params: Record<string, string> };
type Route = { name: string; parts: string[]; score: number };
const segments = (path: string) => path.split("/").filter(Boolean);

export class Router {
  private routes: Route[] = [];
  add(pattern: string, name: string) {
    const parts = segments(pattern);
    const score = parts.filter(p => !p.startsWith(":")).length;
    this.routes.push({name, parts, score});
    this.routes.sort((a, b) => b.score - a.score);
  }
  match(path: string): Match | null {
    const input = segments(path);
    for (const route of this.routes) {
      if (route.parts.length !== input.length) continue;
      const params: Record<string,string> = {};
      if (route.parts.every((part, i) => {
        if (part.startsWith(":")) { params[part.slice(1)] = input[i]; return true; }
        return part === input[i];
      })) return { name: route.name, params };
    }
    return null;
  }
}
