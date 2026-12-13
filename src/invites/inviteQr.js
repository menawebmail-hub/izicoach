import { encode } from "uqr";

// QR of a per-student invite link (InviteModal). `uqr` builds the module matrix; we turn the dark
// modules into one SVG path (one unit square per module) so React renders it without injected markup.
// border: 4-module quiet zone (QR spec) so phone cameras lock on reliably. ecc "M": ~15% recovery.
export function inviteQrPath(text) {
  const { size, data } = encode(text, { ecc: "M", border: 4 });
  let d = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y][x]) d += "M" + x + " " + y + "h1v1h-1z";
    }
  }
  return { size, d };
}
