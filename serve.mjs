import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { extname } from "node:path";

const files = new Set(["index.html", "styles.css", "app.mjs", "core.mjs"]);
for (const name of await readdir(new URL("./fixtures/", import.meta.url))) {
  if (name.endsWith(".json")) files.add(`fixtures/${name}`);
}
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const port = Number(process.env.PORT ?? 8792);
createServer(async (request, response) => {
  if (!["GET", "HEAD"].includes(request.method)) {
    response.writeHead(405, { Allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }
  const pathname = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
  if (!files.has(pathname)) {
    response.writeHead(404).end("Not found");
    return;
  }
  try {
    const body = await readFile(new URL(pathname, import.meta.url));
    response.writeHead(200, {
      "Content-Type": types[extname(pathname)],
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    }).end(request.method === "HEAD" ? undefined : body);
  } catch {
    response.writeHead(404).end("Not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Release Gate Lab at http://127.0.0.1:${port}/`));
