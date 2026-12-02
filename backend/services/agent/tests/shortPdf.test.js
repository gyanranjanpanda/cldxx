import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { documentRequest } from "../docgen/request.js";
import { generateDocument } from "../docgen/pipeline.js";
import { closeBrowser } from "../docgen/exporters/pdf.js";
import { writeAllSections } from "../docgen/agents/writer.agent.js";

test("short PDF requests preserve the stated page limit", () => {
  assert.deepEqual(documentRequest("create a pdf of student resume in 1 or 2 page"), {
    kind: "resume", maxPages: 2, compact: true,
  });
  assert.equal(documentRequest("make a one-page CV").maxPages, 1);
  assert.equal(documentRequest("create a 3-page project brief").maxPages, 3);
  assert.equal(documentRequest("write a long research report").compact, false);
});

test("cloud résumé writer retries format advice instead of publishing it", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    const text = calls === 1 ? "One-page vs. two-page resume formats" : "[Your Name] · [Email]";
    return Response.json({ candidates: [{ content: { role: "model", parts: [
      { text: JSON.stringify({ sections: [{ id: "s1", blocks: [{ type: "paragraph", text }] }] }) },
    ] }, finishReason: "STOP" }] });
  });
  const blocks = await writeAllSections(
    [{ id: "s1", name: "Contact & Profile", description: "Candidate contact details", layout: "prose" }],
    { topic: "create a student resume", format: "pdf", request: { kind: "resume", maxPages: 2, compact: true },
      modelState: { keys: { google: "AQ." + "a".repeat(60) } } },
  );
  assert.equal(calls, 2);
  assert.match(blocks.at(-1).text, /\[Your Name\]/);
});

test("cloud résumé exports the actual document within two pages", async (t) => {
  t.after(closeBrowser);
  const prompts = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.systemInstruction?.parts?.[0]?.text || "";
    const request = JSON.parse(body.contents.at(-1).parts[0].text);
    prompts.push(system);
    const sections = request.sections.map(({ id, name }) => {
      if (name === "Contact & Profile") return { id, blocks: [
        { type: "paragraph", text: "[Your Name] · [Email] · [Phone] · [City] · [Portfolio]" },
        { type: "paragraph", text: "Student seeking an internship in [Field]. Interested in [Area] and [Area]." },
      ] };
      if (name === "Skills") return { id, blocks: [
        { type: "two_col", columns: [
          { title: "Technical", items: ["[Skill 1]", "[Skill 2]"] },
          { title: "Other", items: ["[Skill 3]", "[Skill 4]"] },
        ] },
      ] };
      return { id, blocks: [
        { type: "bullets", items: [
          "[Organisation or project] — [Role or degree], [Date]",
          "[Relevant achievement, contribution, or activity]",
        ] },
      ] };
    });
    return Response.json({ candidates: [{ content: { role: "model", parts: [
      { text: JSON.stringify({ sections }) },
    ] }, finishReason: "STOP" }] });
  });

  const result = await generateDocument({
    topic: "create a pdf of student resume in 1 or 2 page",
    modelState: { keys: { google: "AQ." + "a".repeat(60) } },
  });
  assert.equal(result.doc.meta.title, "Student Resume");
  assert.ok(result.meta.pages >= 1 && result.meta.pages <= 2);
  assert.ok(!result.doc.blocks.some(({ type }) => ["cover", "toc", "conclusion", "section_break"].includes(type)));
  assert.ok(result.buffer.subarray(0, 4).equals(Buffer.from("%PDF")));
  assert.ok(prompts.some((prompt) => prompt.includes("actual student resume")));
  if (process.env.CLDX_PDF_TEST_OUTPUT) await writeFile(process.env.CLDX_PDF_TEST_OUTPUT, result.buffer);
});
