import assert from "node:assert/strict";
import test from "node:test";

import { herdrPageFromSearch } from "../../web/src/lib/herdr.js";

test("only an explicit embed parameter turns Herdr mode on", () => {
  assert.equal(herdrPageFromSearch(""), null);
  assert.equal(herdrPageFromSearch("?embed=other&pane=p1"), null);
  assert.deepEqual(herdrPageFromSearch("?embed=herdr"), {});
  assert.deepEqual(herdrPageFromSearch("?embed=herdr&pane=p1"), { pane: "p1" });
});
