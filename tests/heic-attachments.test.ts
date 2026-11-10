import { describe, expect, it } from "vitest";
import { looksLikeHeic, normalizeForEmail } from "@/lib/uploads/heic";
import { buildRawEmail } from "@/lib/email/mime";

/**
 * iPhone camera-roll photos are HEIC, which most mail clients cannot open. The
 * composer converts them to JPEG before upload so the customer always receives
 * a viewable image. This guards the two halves that are checkable in Node:
 *
 *   - the DETECTION that decides whether to convert (a missed HEIC ships a
 *     `.heic` the recipient can't open; a false positive hands AVIF to a HEIC
 *     decoder), and
 *   - the OUTBOUND MIME, proving that once a part is a JPEG the recipient is
 *     handed `image/jpeg`, not `image/heic`.
 *
 * The actual libheif conversion runs only in a browser (WASM) and is proven
 * separately in headless Chromium; it is not exercised here.
 */

/** A minimal ISO-BMFF header: [box size] 'ftyp' <major brand>. */
function ftyp(brand: string, extra: number[] = []): Uint8Array {
  const enc = (s: string) => [...s].map((c) => c.charCodeAt(0));
  return new Uint8Array([
    0x00, 0x00, 0x00, 0x18, // box size
    ...enc("ftyp"),
    ...enc(brand),
    0x00, 0x00, 0x00, 0x00, // minor version
    ...extra,
  ]);
}

function file(bytes: Uint8Array, name: string, type = ""): File {
  return new File([bytes.buffer as ArrayBuffer], name, { type });
}

describe("looksLikeHeic", () => {
  it("flags a real HEIF brand on the bytes alone", async () => {
    expect(await looksLikeHeic(file(ftyp("heic"), "photo.jpg"))).toBe(true);
    expect(await looksLikeHeic(file(ftyp("heix"), "x"))).toBe(true);
    expect(await looksLikeHeic(file(ftyp("hevc"), "x"))).toBe(true);
  });

  it("flags a generic mif1 brand only when the name/type says HEIC too", async () => {
    // A Mac can label a HEIC with the generic ISO brand.
    expect(await looksLikeHeic(file(ftyp("mif1"), "IMG_0001.HEIC"))).toBe(true);
    expect(await looksLikeHeic(file(ftyp("mif1"), "x", "image/heif"))).toBe(true);
    // Bare mif1 with no HEIC hint is NOT converted — that is how AVIF sneaks in.
    expect(await looksLikeHeic(file(ftyp("mif1"), "photo.jpg"))).toBe(false);
  });

  it("does NOT flag AVIF, JPEG or PNG", async () => {
    expect(await looksLikeHeic(file(ftyp("avif"), "photo.avif", "image/avif"))).toBe(false);
    expect(
      await looksLikeHeic(file(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "p.jpg", "image/jpeg"))
    ).toBe(false);
    expect(
      await looksLikeHeic(
        file(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "p.png", "image/png")
      )
    ).toBe(false);
  });
});

describe("normalizeForEmail", () => {
  it("returns a non-HEIC file untouched (no conversion, same reference)", async () => {
    const jpeg = file(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "p.jpg", "image/jpeg");
    expect(await normalizeForEmail(jpeg)).toBe(jpeg);
  });
});

describe("outbound MIME is what the recipient opens", () => {
  const base = {
    fromEmail: "me@blankssportsnutrition.com",
    to: "customer@example.com",
    subject: "Your photo",
    bodyText: "Here you go",
    messageId: "<m@blankssportsnutrition.com>",
  };
  const decode = (raw: string) => Buffer.from(raw, "base64url").toString("utf8");

  it("carries a converted JPEG as image/jpeg with a .jpg filename", () => {
    const message = decode(
      buildRawEmail({
        ...base,
        attachments: [
          { filename: "IMG_0001.jpg", mimeType: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
        ],
      })
    );
    expect(message).toMatch(/Content-Type: multipart\/mixed/);
    expect(message).toMatch(/Content-Type: image\/jpeg; name="IMG_0001.jpg"/);
    expect(message).toMatch(/Content-Disposition: attachment; filename="IMG_0001.jpg"/);
    expect(message).not.toMatch(/image\/heic/);
  });

  it("would otherwise carry a raw HEIC verbatim — the exact unopenable part conversion prevents", () => {
    // Documents the failure mode: the MIME layer frames whatever mime_type it
    // is given, so an unconverted HEIC reaches the recipient as image/heic.
    const message = decode(
      buildRawEmail({
        ...base,
        attachments: [
          { filename: "IMG_0001.heic", mimeType: "image/heic", bytes: new Uint8Array([0, 0, 0, 0]) },
        ],
      })
    );
    expect(message).toMatch(/Content-Type: image\/heic; name="IMG_0001.heic"/);
  });
});
