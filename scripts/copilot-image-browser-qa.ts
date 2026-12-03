import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { copilotImage } from "../server/copilot.ts";
import { runRecordedTranscriptImageQa } from "./image-browser-helpers.ts";

const RED = "copilot:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
const BLUE = "copilot:c75fe07b33afb7b182fa53cd500727a7cfa1699443a17d87d053d6536ad65438";

await runRecordedTranscriptImageQa({
  tempPrefix: "herdr-copilot-image-browser-",
  source: "copilot-transcript",
  prepareEvents(root) {
    const eventsPath = join(root, "events.jsonl");
    copyFileSync(new URL("../server/fixtures/copilot-pictures-1.0.105-events.jsonl", import.meta.url), eventsPath);
    return eventsPath;
  },
  resolveImage: copilotImage,
  readyText: "Red. Blue.",
  expectedSize: [48, 48],
  expectedRefs: [RED, BLUE],
  shotPrefix: "copilot-images",
  passMessage: "a Copilot prompt's attached picture and its view tool's picture decode from the recorded session",
});
