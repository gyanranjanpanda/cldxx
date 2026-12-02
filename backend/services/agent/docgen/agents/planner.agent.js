/**
 * Planner Agent — turns a topic into a document outline.
 *
 * The planner commits to a LAYOUT per section before a single word is written.
 * That ordering is the whole point: when composition is chosen first, the writer
 * is writing *into* a shape and can be held to that shape's word budget. When
 * content came first (the old behaviour) every section defaulted to prose and
 * bullets, and the renderer had nothing to work with but a column of text.
 *
 * The planner does NOT write content — only structure.
 */

import { getModel, invokePdfModel } from "../../utils/model.js";
import { extractJson }   from "../schemas/document.schema.js";
import { layoutCatalogue, enforceRhythm, LAYOUTS } from "../design/layouts.js";
import { bus }           from "../events/bus.js";

const COMPACT_LAYOUTS = new Set(["prose", "bullets", "two_col", "steps"]);

function resumeOutline(topic, maxPages) {
  const sections = [
    { name: "Contact & Profile", layout: "prose", description: "Write the candidate name, contact details and a short student profile. Use bracketed placeholders for details the user did not provide." },
    { name: "Education", layout: "bullets", description: "Show degree, college, dates and academic highlights. Use bracketed placeholders for unknown facts." },
    { name: maxPages === 1 ? "Projects & Experience" : "Projects", layout: "bullets", description: "Show concise, achievement-focused project and experience entries. Use placeholders instead of inventing employers, metrics or dates." },
    ...(maxPages === 1 ? [] : [{ name: "Experience & Activities", layout: "bullets", description: "Show internships, volunteering or leadership only as fill-in placeholders unless facts were provided." }]),
    { name: "Skills", layout: "two_col", description: "Group technical and transferable skills. Use placeholders for skills not supplied by the user." },
  ].map((section, i) => ({ ...section, id: `s${i + 1}` }));
  return { title: /\bstudent\b/i.test(topic) ? "Student Resume" : "Resume", subtitle: "", sections };
}

function systemPrompt(format, request = {}) {
  const isDeck = format === "pptx";
  const compact = !isDeck && request.compact;
  const maxSections = request.maxPages === 1 ? 3 : request.maxPages === 2 ? 4 : 5;

  return `You are a document planner. Given a topic, design the STRUCTURE of a professional ${isDeck ? "slide deck" : "document"}.

You MUST respond with a single JSON object — no markdown, no prose.

{
  "title": "${isDeck ? "Deck" : "Document"} Title",
  "subtitle": "One-line description",
  "sections": [
    {
      "id": "s1",
      "name": "Section Name",
      "description": "What this section must establish, in one sentence",
      "layout": "bullets"${isDeck ? ',\n      "notes": "What the presenter says over this slide"' : ""}
    }
  ]
}

AVAILABLE LAYOUTS — pick the one that fits what the section has to DO:
${compact
    ? layoutCatalogue(format).split("\n").filter((line) => [...COMPACT_LAYOUTS].some((layout) => line.trimStart().startsWith(layout + " "))).join("\n")
    : layoutCatalogue(format)}

RULES:
- Plan ${compact ? `at most ${maxSections} short sections for a document of no more than ${request.maxPages} page(s)` : isDeck ? "8-12 slides" : "6-10 sections"}.
${compact ? `- Use only prose, bullets, two_col or steps. They flow together on a page. Do not make cover pages, contents pages, standalone visuals or section dividers.
- The result is the requested document itself, not an article explaining its format.
- Keep each section focused so all content fits within ${request.maxPages} page(s).` : `- Choose the layout from the section's JOB, not from habit. A section comparing two
  options is "comparison". A section with real numbers is "metrics" or "chart". A
  section describing how something is wired together is "diagram".
- VARIETY IS MANDATORY: never use the same layout more than twice in the whole
  outline, and never twice in a row. An outline that is mostly "bullets" is a failure.
- At least ONE THIRD of sections must use a visual layout: metrics, chart, diagram,
  timeline, comparison, steps, or table.
- Only choose "chart" or "metrics" when the topic genuinely has quantities. Do not
  invent statistics to justify a layout — pick a different layout instead.
- Only choose "code" for technical topics.
- Use "prose" sparingly — at most twice in the whole outline.
- "quote" is a rhythm device: at most one, never first or last.`}
- id must be unique: s1, s2, s3, …${isDeck ? "\n- notes: 2-3 sentences of speaker notes per slide." : ""}
- Start JSON with { — no fences.`;
}

/**
 * @param {string} topic
 * @param {{ jobId?: string, format?: "pdf"|"pptx", style?: string }} [opts]
 * @returns {Promise<{ title: string, subtitle: string, sections: object[] }>}
 */
export async function plan(topic, opts = {}) {
  const { jobId = "", format = "pdf", style = "Professional", sovereign = false, modelState = {}, request = {} } = opts;
  bus.emit("planner.started", { jobId, topic, format });

  if (format === "pdf" && request.compact && request.kind === "resume") {
    const outline = resumeOutline(topic, request.maxPages);
    bus.emit("planner.finished", { jobId, sections: outline.sections.length, layouts: outline.sections.map((s) => s.layout), corrections: [] });
    return outline;
  }

  const messages = [
    { role: "system", content: systemPrompt(format, request) },
    { role: "user",   content: `Create an outline for: ${topic}\n\nTone: ${style}` },
  ];
  const response = format === "pdf" && !sovereign
    ? await invokePdfModel({ ...modelState, sovereign }, messages)
    : await getModel(format === "pptx" ? "ppt" : "pdf", { sovereign }).invoke(messages);

  const parsed = extractJson(response.text ?? response.content ?? "");

  const usableSections = Array.isArray(parsed?.sections)
    ? parsed.sections.filter((section) => typeof section?.name === "string" && section.name.trim())
    : [];
  if (!usableSections.length) {
    throw Object.assign(new Error("Planner returned an invalid outline"), { code: "PDF_PLANNER_OUTPUT" });
  }

  // Drop layouts the model invented, then enforce rhythm structurally. The prompt
  // asks for variety; this guarantees it even when the model ignores the ask.
  const maxSections = request.maxPages === 1 ? 3 : request.maxPages === 2 ? 4 : 5;
  const planned = request.compact ? usableSections.slice(0, maxSections) : usableSections;
  const cleaned = planned.map((s, i) => ({
    ...s,
    id:     `s${i + 1}`,
    name:   s.name.trim().slice(0, 300),
    description: typeof s.description === "string" ? s.description.slice(0, 4000) : s.name,
    layout: LAYOUTS[s.layout] && !LAYOUTS[s.layout].structural && (!request.compact || COMPACT_LAYOUTS.has(s.layout)) ? s.layout : "bullets",
  }));

  const { sections, changes } = request.compact ? { sections: cleaned, changes: [] } : enforceRhythm(cleaned);
  if (changes.length) console.log(`[planner] Rhythm corrections: ${changes.join("; ")}`);

  bus.emit("planner.finished", {
    jobId,
    sections: sections.length,
    layouts: sections.map((s) => s.layout),
    corrections: changes,
  });

  const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title : topic;
  const subtitle = typeof parsed.subtitle === "string" ? parsed.subtitle : "";
  return { title: title.slice(0, 300), subtitle: subtitle.slice(0, 300), sections };
}
