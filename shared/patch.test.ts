import { describe, expect, it } from "bun:test";
import { patchFiles, patchText } from "./patch.ts";

const PATCH = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: docs/b.md\n+hi\n*** End Patch\n";

describe("Codex patches", () => {
  it("extracts raw or wrapped patches, handles large scripts, and lists touched files once in order", () => {
    expect([
      patchText(PATCH), patchText(`text(await tools.apply_patch(${JSON.stringify(PATCH)}));\nconsole.log("done")`),
      patchText("await tools.apply_patch(`" + PATCH + "`)"), patchText("tools.exec_command({cmd: 'ls'})"),
      patchText('tools.apply_patch("not a patch")'),
      patchText(`tools.apply_patch(patch); tools.apply_patch("unclosed\\"); tools.apply_patch( ${JSON.stringify(PATCH)})`),
      patchText(`tools.apply_patch(patch);\ntools.apply_patch(\n  ${JSON.stringify(PATCH)})`),
      patchFiles(PATCH + "*** Update File: src/a.ts\n*** Delete File: old.txt\n"),
    ]).toEqual([PATCH, PATCH, PATCH, null, null, null, PATCH, ["src/a.ts", "docs/b.md", "old.txt"]]);
    const line = '+const path = "C:\\\\tmp\\\\a.txt"; // a line of a large edit\n';
    for (const lines of [3_000, 30_000]) {
      const patch = `*** Begin Patch\n*** Add File: big.ts\n${line.repeat(lines)}*** End Patch\n`;
      expect([patchText(`text(await tools.apply_patch(${JSON.stringify(patch)}));`), patchText("await tools.apply_patch(`" + patch + "`)")]).toEqual([patch, patch]);
    }
  });
});
