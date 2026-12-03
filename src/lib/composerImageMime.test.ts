import { describe, expect, test } from "bun:test";
import { composerImageMimeType, normalizeComposerImageFile, uploadableImage, withoutJpegMetadata } from "./composerImageMime.ts";

const bytesOf = async (blob: Blob): Promise<number[]> => [...new Uint8Array(await blob.arrayBuffer())];
const stripBytes = async (data: readonly number[]): Promise<number[]> => bytesOf(await withoutJpegMetadata(new Blob([new Uint8Array(data)], { type: "image/jpeg" })));

describe("composerImageMimeType", () => {
  test.each([
    ["shot.PNG", "image/png"], ["photo.jpg", "image/jpeg"], ["photo.jpeg", "image/jpeg"],
    ["photo.jfif", "image/jpeg"], ["photo.JPE", "image/jpeg"], ["animation.gif", "image/gif"], ["screen.webp", "image/webp"],
  ] as const)("infers %s -> %s for missing and generic MIME types", (name, mime) => {
    expect([composerImageMimeType(name, ""), composerImageMimeType(name, "application/octet-stream")]).toEqual([mime, mime]);
  });

  test("leaves explicit MIME types and unknown extensions alone", () => {
    expect([
      composerImageMimeType("photo.png", "text/plain"), composerImageMimeType("photo.heic", ""),
      composerImageMimeType("photo", "application/octet-stream"), composerImageMimeType(".png", ""),
    ]).toEqual([null, null, null, null]);
  });

  test("normalizes a generic image file for the image upload path", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const source = new File([png], "screen.png", { type: "application/octet-stream", lastModified: 123 });
    const normalized = await normalizeComposerImageFile(source);
    expect(normalized).not.toBe(source);
    expect([normalized.type, normalized.name, normalized.lastModified]).toEqual(["image/png", source.name, source.lastModified]);
    expect(new Uint8Array(await normalized.arrayBuffer())).toEqual(png);
    const unknown = new File(["x"], "notes.txt");
    expect(await normalizeComposerImageFile(unknown)).toBe(unknown);
  });
});

const segment = (marker: number, body: readonly number[]): number[] => [0xff, marker, 0, body.length + 2, ...body];
const jfif = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]);
const icc = segment(0xe2, [...new TextEncoder().encode("ICC_PROFILE\0"), 1, 1, 3]);
const dummyExif = segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 7]);
const frame = segment(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
const scanHeader = segment(0xda, [1, 1, 0, 0, 63, 0]);
const scan = [...frame, ...scanHeader, 0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd9];
const withoutMetadataBytes: number[] = [0xff, 0xd8, ...jfif, ...icc, ...scan];
const jpegBytes: Uint8Array<ArrayBuffer> = new Uint8Array([0xff, 0xd8, ...jfif, ...dummyExif, ...icc, ...segment(0xed, [8, 8]), ...scan]);

describe("withoutJpegMetadata", () => {
  test.each([
    ["APP1 and APP13", [...jpegBytes]],
    ["camera Picture Info and unknown APP segments", [0xff, 0xd8, ...jfif, ...icc, ...segment(0xec, [...new TextEncoder().encode("Picture Info\0Type=GateCam\nSerial#=987654\nTimeDate=1614834367")]), ...[0xe0, 0xe2, 0xe3, 0xee, 0xef].flatMap((m) => segment(m, [1, 2, 3])), ...scan]],
    ["fill bytes before markers", [0xff, 0xd8, 0xff, ...jfif, 0xff, 0xff, ...dummyExif, ...icc, 0xff, ...scan]],
    ["second frame and MPF index", [0xff, 0xd8, ...jfif, ...segment(0xe2, [0x4d, 0x50, 0x46, 0, 1, 2]), ...icc, ...scan, 0xff, 0xd8, ...dummyExif, ...scan]],
    ["stray bytes between segments", [0xff, 0xd8, 0x00, ...jfif, 0x12, 0x34, ...dummyExif, ...icc, ...scan]],
  ] as const)("strips %s and keeps JFIF, ICC, frame and scan byte for byte", async (_name, data) => {
    expect(await stripBytes(data)).toEqual(withoutMetadataBytes);
  });

  test("keeps only the Exif orientation, in both big-endian and little-endian TIFF", async () => {
    const tiff = (entries: readonly number[][]): number[] => [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, entries.length, ...entries.flat(), 0, 0, 0, 0];
    const exif = (entries: readonly number[][]): number[] => segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff(entries)]);
    const orientation = [0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0];
    const make = [0x01, 0x0f, 0, 2, 0, 0, 0, 4, 0x41, 0x70, 0x70, 0];
    expect(await stripBytes([0xff, 0xd8, ...jfif, ...exif([orientation, make]), ...icc, ...scan])).toEqual([0xff, 0xd8, ...jfif, ...exif([orientation]), ...icc, ...scan]);

    const littleEndian = segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]);
    expect(await stripBytes([0xff, 0xd8, ...littleEndian, ...scan])).toEqual([0xff, 0xd8, ...exif([orientation]), ...scan]);
  });

  test("drops invalid, out-of-bounds, and truncated-count Exif segments", async () => {
    const entry = [0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0];
    const valid = [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, ...entry, 0, 0, 0, 0];
    const edits: Readonly<Record<number, number | undefined>>[] = [{ 6: 0x5a, 7: 0x5a }, { 9: 1 }, { 19: 2 }, { 23: 2 }, { 25: 9 }];
    const invalidBodies = [
      ...edits.map((change) => valid.map((value, index) => change[index] ?? value)),
      [...valid.slice(0, 15), 2, ...entry, ...entry, 0, 0, 0, 0],
      [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0x10, 0, 0, 0],
      [0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, ...entry, 0, 0, 0, 0],
    ];
    for (const body of invalidBodies) expect(await stripBytes([0xff, 0xd8, ...segment(0xe1, body), ...scan])).toEqual([0xff, 0xd8, ...scan]);
  });

  test("reads the scan past fill bytes before a restart marker, and leaves non-JPEG bytes alone", async () => {
    const filledScan = [...frame, ...scanHeader, 0x11, 0xff, 0xff, 0xd0, 0x22, 0xff, 0xff, 0x00, 0x33, 0xff, 0xd9];
    expect(await stripBytes([0xff, 0xd8, ...jfif, ...filledScan, 0xff, 0xd8, ...dummyExif, ...scan])).toEqual([0xff, 0xd8, ...jfif, ...filledScan]);
    const other = new Blob(["not a jpeg"], { type: "image/jpeg" });
    expect(await withoutJpegMetadata(other)).toBe(other);
  });
});

describe("uploadableImage", () => {
  const jpeg = async (): Promise<Blob> => new Blob(["jpeg bytes"], { type: "image/jpeg" });
  const ftyp = (major: string, compat: readonly string[] = []): Uint8Array<ArrayBuffer> => {
    const size = 16 + compat.length * 4;
    const bytes = new Uint8Array(new ArrayBuffer(size));
    new DataView(bytes.buffer).setUint32(0, size, false);
    const enc = new TextEncoder();
    bytes.set(enc.encode(`ftyp${major}`), 4);
    compat.forEach((brand, index) => bytes.set(enc.encode(brand), 16 + index * 4));
    return bytes;
  };
  const STILL_HEIC = ftyp("heic", ["mif1", "heic"]);
  const STILL_HEIF = ftyp("mif1", ["mif1", "heif"]);
  const ANIMATED_HEIC = ftyp("msf1", ["msf1", "heic", "hevc"]);
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

  test("hands an agent a JPEG for an iPhone's HEIC or HEIF photo, including 64-bit ftyp sizes", async () => {
    const largeFtyp = new Uint8Array(32);
    const view = new DataView(largeFtyp.buffer);
    view.setUint32(0, 1, false);
    largeFtyp.set(new TextEncoder().encode("ftyp"), 4);
    view.setBigUint64(8, 32n, false);
    largeFtyp.set(new TextEncoder().encode("heic"), 16);
    largeFtyp.set(new TextEncoder().encode("mif1"), 24);
    const cases: readonly File[] = [
      new File([STILL_HEIC], "IMG_0001.HEIC", { type: "image/heic", lastModified: 7 }),
      new File([STILL_HEIC], "IMG_0002.heic", { type: "" }),
      new File([STILL_HEIC], "IMG_0003.HEIC", { type: "application/octet-stream" }),
      new File([STILL_HEIF], "photo.heif", { type: "image/heif" }),
      new File([STILL_HEIC], ".heic", { type: "image/heic" }),
      new File([largeFtyp], "large.heic", { type: "image/heic" }),
    ];
    const converted = await Promise.all(cases.map((file) => uploadableImage(file, jpeg)));
    expect(converted.map((f) => [f.name, f.type])).toEqual([
      ["IMG_0001.jpg", "image/jpeg"], ["IMG_0002.jpg", "image/jpeg"], ["IMG_0003.jpg", "image/jpeg"],
      ["photo.jpg", "image/jpeg"], ["photo.jpg", "image/jpeg"], ["large.jpg", "image/jpeg"],
    ]);
    expect([converted[0]!.lastModified, await converted[0]!.text()]).toEqual([7, "jpeg bytes"]);
  });

  test("leaves animated HEIC/HEIF sequences, AVIF, non-HEIF payloads, and other files untouched without decoding", async () => {
    const lateSequence = ftyp("heic", ["mif1", "heic", "pad1", "pad2", "pad3", "pad4", "pad5", "pad6", "pad7", "pad8", "pad9", "pa10", "avis", "msf1"]);
    const avifStill = ftyp("avif", ["avif", "mif1", "miaf"]);
    const passthrough = [
      new File([ANIMATED_HEIC], "sticker.heics", { type: "image/heic-sequence" }),
      new File([ANIMATED_HEIC], "animated.heic", { type: "image/heic-sequence" }),
      new File([ANIMATED_HEIC], "burst.heif", { type: "image/heif-sequence" }),
      new File([ANIMATED_HEIC], "sticker.heics", { type: "image/heic" }),
      new File([ANIMATED_HEIC], "sticker.heic", { type: "" }),
      new File([lateSequence], "late-seq.heif", { type: "" }),
      new File([avifStill], "white.heif", { type: "" }),
      new File([PNG_BYTES], "shot.png", { type: "image/png" }),
      new File([PNG_BYTES], "renamed.heic", { type: "image/png" }),
      new File([PNG_BYTES], "renamed.heic", { type: "application/octet-stream" }),
      new File([PNG_BYTES], "renamed.heic", { type: "" }),
      new File(["log"], "notes.heic.txt", { type: "text/plain" }),
    ];
    const decoded: Blob[] = [];
    for (const file of passthrough) expect(await uploadableImage(file, async (blob) => { decoded.push(blob); return jpeg(); })).toBe(file);
    expect(decoded).toEqual([]);
  });

  test("sends a HEIC photo as it is when this browser cannot decode it", async () => {
    const photo = new File([STILL_HEIC], "IMG_0001.HEIC", { type: "image/heic" });
    expect(await uploadableImage(photo, async () => null)).toBe(photo);
    expect(await uploadableImage(photo, async () => { throw new Error("EncodingError"); })).toBe(photo);
  });

  test("redraws JPEGs (even small or untyped), or strips metadata when redraw is unavailable", async () => {
    const photo = new File([jpegBytes], "IMG_3718.jpeg", { type: "image/jpeg", lastModified: 7 });
    const smaller = await uploadableImage(photo, jpeg);
    expect([smaller.name, smaller.type, smaller.lastModified, await smaller.text()]).toEqual(["IMG_3718.jpg", "image/jpeg", 7, "jpeg bytes"]);
    expect(await (await uploadableImage(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], "IMG_3719.jpg", { type: "image/jpeg" }), jpeg)).text()).toBe("jpeg bytes");

    const renamed = await Promise.all(["photo.jfif", "photo.JPE", "photo.JPG"].map(async (n) => (await uploadableImage(new File([jpegBytes], n, { type: "image/jpeg" }), jpeg)).name));
    expect(renamed).toEqual(["photo.jpg", "photo.jpg", "photo.jpg"]);

    const untyped = await Promise.all([
      new File([jpegBytes], "IMG_3721.JPG", { type: "" }),
      new File([jpegBytes], "IMG_3722.jpeg", { type: "application/octet-stream" }),
    ].map((f) => uploadableImage(f, jpeg)));
    expect(await Promise.all(untyped.map(async (f) => [f.name, f.type, await f.text()]))).toEqual([
      ["IMG_3721.jpg", "image/jpeg", "jpeg bytes"], ["IMG_3722.jpg", "image/jpeg", "jpeg bytes"],
    ]);

    const undrawable = await uploadableImage(new File([jpegBytes], "IMG_3723.jpg", { type: "" }), async () => null);
    expect([undrawable.type, await bytesOf(undrawable)]).toEqual(["image/jpeg", withoutMetadataBytes]);

    const comment = new Uint8Array(segment(0xfe, [...new TextEncoder().encode("Device: Camera Model; captured 2026-08-17")]));
    const commented = new File([jpegBytes.subarray(0, 2), comment, jpegBytes.subarray(2)], "IMG_3720.jpg", { type: "image/jpeg", lastModified: 7 });
    const stripped = await uploadableImage(commented, async () => null);
    expect([stripped.name, stripped.type, stripped.lastModified, await bytesOf(stripped)]).toEqual(["IMG_3720.jpg", "image/jpeg", 7, withoutMetadataBytes]);
  });

  test("preserves mislabeled PNGs, generic attachments, broken JPEGs, and prototype-like extensions", async () => {
    const mislabeled = await uploadableImage(new File([PNG_BYTES], "screen.jpg", { type: "image/jpeg" }), jpeg);
    expect(new Uint8Array(await mislabeled.arrayBuffer())).toEqual(PNG_BYTES);

    const notes = new File(["notes"], "notes.jpg", { type: "application/octet-stream" });
    const sentNotes = await uploadableImage(notes, async () => null);
    expect([sentNotes.name, sentNotes.type, await sentNotes.text()]).toEqual(["notes.jpg", "application/octet-stream", "notes"]);

    const broken = [
      new File([new Uint8Array([0xff, 0xd8]), "not a photo"], "data.jpg", { type: "application/octet-stream" }),
      new File([new Uint8Array([0xff, 0xd8, ...jfif, 0xff, 0xe1, 0, 40, 7])], "truncated.jfif"),
      new File([new Uint8Array([0xff, 0xd8, ...jfif, 0xff, 0xe1, 0])], "short-header.jpeg", { type: "image/jpeg" }),
      new File([jpegBytes.subarray(0, -2)], "partial.jpeg", { type: "image/jpeg" }),
    ];
    const contents = async (file: File) => [file.name, file.type, await bytesOf(file)];
    expect(await Promise.all((await Promise.all(broken.map((f) => uploadableImage(f, async () => null)))).map(contents))).toEqual(await Promise.all(broken.map(contents)));

    const protoNames = ["schema.constructor", "schema.__proto__"];
    const protoOut = await Promise.all(protoNames.map((n) => uploadableImage(new File(["schema"], n, { type: "application/octet-stream" }), jpeg)));
    expect(await Promise.all(protoOut.map(async (f) => [f.name, f.type, await f.text()]))).toEqual(protoNames.map((n) => [n, "application/octet-stream", "schema"]));
  });
});
