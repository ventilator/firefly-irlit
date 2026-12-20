import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const web = new URL("../web/", import.meta.url);

test("every element id referenced by app.js exists in index.html", async () => {
  const html = await readFile(new URL("index.html", web), "utf8");
  const script = await readFile(new URL("app.js", web), "utf8");
  const declared = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const referenced = new Set([...script.matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]));
  const missing = [...referenced].filter((id) => !declared.has(id));
  assert.deepEqual(missing, []);
});
