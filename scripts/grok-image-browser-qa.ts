import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { grokImage } from "../server/grok.ts";
import { runRecordedTranscriptImageQa } from "./image-browser-helpers.ts";

const RED = "grok-image:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
const BLUE = "grok-image:c75fe07b33afb7b182fa53cd500727a7cfa1699443a17d87d053d6536ad65438";

// withBunFixtureBrowser resolves root with realpathSync: grokImage serves only a session file by its real path
await runRecordedTranscriptImageQa({
  tempPrefix: "herdr-grok-image-browser-",
  source: "grok-transcript",
  prepareEvents(root) {
    const eventsPath = join(root, "sessions", "%2Ftmp%2Fgrok-proj", "01a19135-9ed8-7802-9f7f-c2c74a10a956", "updates.jsonl");
    mkdirSync(join(eventsPath, ".."), { recursive: true });
    copyFileSync(new URL("../server/fixtures/grok/pictures-1.0.67.jsonl", import.meta.url), eventsPath);
    return eventsPath;
  },
  resolveImage: grokImage,
  readyText: "blue",
  readyExact: true,
  expectedSize: [48, 48],
  expectedRefs: [RED, BLUE],
  shotPrefix: "grok-images",
  passMessage: "a Grok prompt's picture and its read_file picture decode from the recorded session",
});
