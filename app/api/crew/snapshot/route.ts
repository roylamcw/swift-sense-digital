import { configuration, matches } from "../../telegram/pairing.ts";
import { crewStore, digest } from "../../telegram/crew-store.ts";
import { officeAction, officeAllowed } from "../../telegram/office.ts";
import { snapshot, workbook } from "../../telegram/snapshot.ts";

const headers = { "Cache-Control":"private, no-store" };
const fail = (status:number) => new Response(null,{status,headers});

export async function POST(request: Request) {
  const cfg = configuration(process.env);
  if (!cfg) return fail(404);
  const auth = /^Bearer ([A-Za-z0-9_-]{32}|[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "");
  if (!auth) return fail(403);
  if (!request.body || request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return fail(400);
  const reader = request.body.getReader();
  let body;
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 1024) { await reader.cancel(); return fail(413); }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail(400);
  }
  if (typeof body?.workbook !== "string" || !matches(digest(body.workbook),workbook)) return fail(403);
  const office = body.action === "offer" || body.action === "offers";
  if ((!office && !["link","read","ack"].includes(body.action)) ||
      auth[1].length !== (body.action === "link" ? 32 : 43)) return fail(403);
  try {
    const now = Math.floor(Date.now()/1000);
    if (office) {
      if (!officeAllowed(request.headers.get("x-ssd-office") ?? "", process.env.CREW_OFFICE_SHA256)) return fail(403);
      if (body.action === "offer" && (!body.shift || typeof body.shift !== "object")) return fail(400);
      const response = await officeAction(crewStore(cfg,process.env),cfg,auth[1],body.action === "offer" ? body.shift : null,now);
      if ("error" in response) {
        if (response.error === "denied") return fail(403);
        return Response.json(response,{headers,status:response.error === "invalid" ? 400 : 409});
      }
      return Response.json(response,{headers});
    }
    const result = await snapshot(crewStore(cfg,process.env),auth[1],body.action,body.revision,now);
    if (!result) return fail(403);
    return Response.json(result,{headers});
  } catch {
    return fail(503);
  }
}
