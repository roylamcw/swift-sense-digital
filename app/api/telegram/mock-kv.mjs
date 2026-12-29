// Synthetic REST adapter. Never send test traffic to a live account.
import assert from "node:assert/strict";
export function mockKV() {
  const db = new Map();
  const calls = [];
  return {
    calls, db,
    async fetch(url, init) {
      assert.equal(new URL(url).hostname, "kv.invalid");
      assert.equal(init.redirect, "error");
      const args = JSON.parse(init.body);
      calls.push(args);
      if (args[0] === "MGET") return Response.json({result:args.slice(1).map(k=>db.get(k) ?? null)});
      assert.equal(args[0],"EVAL");
      const [,lua,n,k1,k2,old1,old2,new1,new2] = args;
      assert.equal(n,2);
      assert.match(lua,/'EX', 1200/);
      if ((db.get(k1)??"") !== old1 || (db.get(k2)??"") !== old2) return Response.json({result:0});
      if (old1 !== new1) db.set(k1,new1);
      if (old2 !== new2) db.set(k2,new2);
      return Response.json({result:1});
    },
  };
}
