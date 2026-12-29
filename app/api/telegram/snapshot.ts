import { randomBytes } from "node:crypto";
import { matches } from "./pairing.ts";
import { digest, type Store } from "./crew-store.ts";
import { clock, sgTime } from "./conversation.ts";

// Only a fingerprint is compiled into the server. A link requires a separate,
// single-use invitation issued in the paired Telegram chat.
export const workbook = "d75162f9d9ee7d371c9ee854d6802bf6c39d7fcbac0e40fcae76323e6c38b950";

type Output = {token:string} | {ok:true} | {
  revision:number; availability:(string|number)[][]; activity:(string|number)[][];
};

export function snapshot(store: Store, key: string, action: string, rev: unknown, now: number) {
  return store.run<Output|null>(({profile:p,session:s}) => {
    const deny = {value:null};
    if (action === "link") {
      if (!s.code || now >= s.code.expires || !matches(digest(key),s.code.hash)) return deny;
      delete s.code;
      const token = randomBytes(32).toString("base64url");
      p.link = {hash:digest(token)};
      return {value:{token},write:true};
    }
    if (!p.link || !matches(digest(key),p.link.hash)) return deny;
    if (action === "read") {
      // Project only the current C01 intervals and a bounded log. No session
      // data, private messages or credentials belong in the response.
      return {value:{
        revision:p.revision,
        availability:p.rows.map(r=>["C01",r.day,clock(r.start),clock(r.end),
          r.free ? "Available" : "Unavailable",r.updated,r.revision]),
        activity:p.log.map(e=>[e.revision,e.saved,"C01",e.days.join(", "),"Availability updated"]),
      }};
    }
    if (action !== "ack" || rev !== p.revision) return deny;
    if (p.link.ack === rev) return {value:{ok:true}};
    p.link.ack = rev;
    p.link.at = sgTime(now);
    return {value:{ok:true},write:true};
  });
}
