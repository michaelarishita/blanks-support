"use client";

/**
 * Turn an iPhone camera-roll HEIC into a JPEG, in the browser, before it is
 * uploaded.
 *
 * WHY THIS HAS TO EXIST. Most photos off an iPhone are `image/heic`. The
 * `image/*` accept attribute makes iOS Safari TRANSCODE those to JPEG on the
 * way out — but that is the only path where the transcode happens for free.
 * A file dropped from a Mac, picked through the Files app, or chosen in any
 * non-Safari browser (and in our own headless test) arrives as raw HEIC. The
 * server accepts HEIC, so the upload succeeds and the attachment stores — and
 * then the customer on the other end of the email gets a `.heic` their mail
 * client (Gmail web, Outlook, Android) cannot open. A reply whose photo the
 * recipient cannot view is the failure this converts away: whatever the agent
 * picks, the customer gets a viewable image.
 *
 * Browsers cannot decode HEIC natively (it is HEVC under the hood), so this
 * needs libheif — pulled in via `heic2any`, DYNAMICALLY imported so its ~1.3MB
 * only loads when a HEIC is actually picked and never touches the server build.
 */

// The real HEIF major/compatible brands — the same set the server sniffer
// trusts (lib/uploads/sniff.ts). `mif1`/`msf1` are deliberately NOT here on
// their own: they are shared with AVIF, and treating a bare `mif1` as HEIC
// would hand an AVIF to a HEIC decoder that cannot read it.
const HEIF_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

/**
 * Is this file HEIC/HEIF? Decided from the bytes, with name/type as a cheap
 * pre-filter so we never read bytes for an obvious JPEG.
 *
 * A real HEIF brand in the `ftyp` box is sufficient on its own. `mif1`/`msf1`
 * only count when the NAME or TYPE also says heic/heif — which keeps AVIF
 * (major brand `avif`, type `image/avif`) out while still catching a HEIC that
 * a Mac labelled with the generic brand.
 */
export async function looksLikeHeic(file: File): Promise<boolean> {
  const nameSaysHeic = /\.(heic|heif)$/i.test(file.name);
  const typeSaysHeic = /hei[cf]/i.test(file.type);

  const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  if (ascii(head, 4, 4) !== "ftyp") return false;

  const major = ascii(head, 8, 4);
  if (HEIF_BRANDS.has(major)) return true;
  if ((major === "mif1" || major === "msf1") && (nameSaysHeic || typeSaysHeic)) {
    return true;
  }
  return false;
}

/**
 * Returns a JPEG version of a HEIC file, or the file untouched if it is not
 * HEIC.
 *
 * FAILS OPEN. If the conversion throws (a corrupt file, a libheif edge case),
 * the original is returned rather than dropped — the server still accepts the
 * HEIC, so the worst case is the old behaviour, never a lost photo. The agent
 * sees the chip either way.
 */
export async function normalizeForEmail(file: File): Promise<File> {
  if (!(await looksLikeHeic(file))) return file;

  try {
    const { default: heic2any } = await import("heic2any");
    const converted = await heic2any({
      blob: file,
      toType: "image/jpeg",
      quality: 0.9,
    });
    const blob = Array.isArray(converted) ? converted[0] : converted;
    const name = file.name.replace(/\.(heic|heif)$/i, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg" });
  } catch (e) {
    console.warn("[heic] could not convert to JPEG, uploading original:", e);
    return file;
  }
}
