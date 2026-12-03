import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./compress.functions.ts", import.meta.url), "utf8");

describe("compression audit hardening", () => {
  test("a job swept from starting cannot be flipped back to processing", () => {
    const startUpdate = source.slice(
      source.indexOf('status: "processing"'),
      source.indexOf('return { jobId, already: false'),
    );
    expect(startUpdate).toContain('.eq("id", row.id)');
    expect(startUpdate).toContain('.eq("status", "starting")');
  });

  test("a finished handoff reuses its saved CID and stores a new one", () => {
    const handoff = source.slice(source.indexOf("export const stageCompressedForUpload"));
    expect(handoff.indexOf("if (row.upload_cid)")).toBeLessThan(handoff.indexOf("callPinLambda"));
    expect(handoff).toContain('.update({ upload_cid: cid })');
    expect(handoff).toContain('.is("upload_cid", null)');
  });
});
