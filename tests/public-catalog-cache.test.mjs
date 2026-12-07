import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("only successful anonymous catalog GETs without query keys get the CDN TTL", async () => {
  const source = await read("../app/api/site/route.ts");
  let catalog = { products: [{ id: "one", price: "100.000" }] };
  let broken = false;
  const modules = {
    "next/server": { NextResponse: Response },
    "@/lib/api-errors": { jsonError: () => Response.json({}, { status: 500 }) },
    "@/lib/site-content": {
      readSiteContent: async () => {
        if (broken) throw new Error("Database unavailable");
        return catalog;
      },
      writeSiteContentFromAdmin: async (value) => { catalog = value; return value; }
    }
  };
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const routes = {};
  new Function("exports", "require", outputText)(routes, (name) => modules[name]);
  const url = "https://store.invalid/api/site";
  const response = await routes.GET(new Request(url));
  assert.match(response.headers.get("vercel-cdn-cache-control"), /s-maxage=20/);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), catalog);
  const saved = await routes.PUT(new Request(url, {
    method: "PUT", body: JSON.stringify({ products: [] })
  }));
  assert.equal(saved.headers.has("vercel-cdn-cache-control"), false);
  for (const request of [
    new Request(url + "?t=1"),
    new Request(url, { headers: { Authorization: "Basic staging" } })
  ]) {
    const fresh = await routes.GET(request);
    assert.equal(fresh.headers.has("vercel-cdn-cache-control"), false);
    assert.deepEqual(await fresh.json(), catalog);
  }
  broken = true;
  await assert.rejects(routes.GET(new Request(url)), /Database unavailable/);
});

test("storefront catalog uses a shared URL while admin and purchase checks stay fresh", async () => {
  for (const file of ["../preview.html", "../public/preview.html"]) {
    const storefront = await read(file);
    assert.match(storefront, /async function loadSiteContent\(\)[\s\S]*?fetch\(`\$\{paymentApiBase\}\/api\/site`\)/);
    assert.match(storefront, /\/api\/inventory\/availability\?productId=[^\n]+cache: "no-store"/);
  }
  const editor = await read("../app/admin/site/site-editor.tsx");
  assert.match(editor, /fetch\("\/api\/admin\/site", \{ cache: "no-store" \}\)/);
  const shipping = await read("../app/api/site/shipping/route.ts");
  assert.match(shipping, /no-store/);
});
