import { Buffer } from "buffer";
import WordOleExtractor from "word-extractor/lib/word-ole-extractor";
import BufferReader from "word-extractor/lib/buffer-reader";
import { t } from "../i18n";
import type { Renderer } from "../types";

function cleanParagraphs(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
}

export const renderDoc: Renderer = async ({ bytes, host }) => {
  const extractor = new WordOleExtractor();
  const doc = await extractor.extract(new BufferReader(Buffer.from(bytes)));

  const sections: Array<{ label: string; paragraphs: string[] }> = [];
  const headers = cleanParagraphs(doc.getHeaders({ includeFooters: false }));
  const body = cleanParagraphs(doc.getBody());
  const footers = cleanParagraphs(doc.getFooters());
  const footnotes = cleanParagraphs(doc.getFootnotes());
  const endnotes = cleanParagraphs(doc.getEndnotes());
  const comments = cleanParagraphs(doc.getAnnotations());
  const textboxes = cleanParagraphs(doc.getTextboxes({ includeHeadersAndFooters: false, includeBody: false }));

  if (headers.length) sections.push({ label: t("docHeader"), paragraphs: headers });
  if (body.length) sections.push({ label: "", paragraphs: body });
  if (textboxes.length) sections.push({ label: t("docTextboxes"), paragraphs: textboxes });
  if (footnotes.length) sections.push({ label: t("docFootnotes"), paragraphs: footnotes });
  if (endnotes.length) sections.push({ label: t("docEndnotes"), paragraphs: endnotes });
  if (comments.length) sections.push({ label: t("docComments"), paragraphs: comments });
  if (footers.length) sections.push({ label: t("docFooter"), paragraphs: footers });

  if (sections.length === 0) {
    throw new Error(t("docEmpty"));
  }

  const wrapper = document.createElement("div");
  wrapper.className = "kfp-doc-page kfp-doc-legacy";

  const note = document.createElement("div");
  note.className = "kfp-legacy-note";
  note.textContent = t("docLegacyNote");
  wrapper.appendChild(note);

  let blockIndex = 0;
  for (const section of sections) {
    if (section.label) {
      const heading = document.createElement("div");
      heading.className = "kfp-doc-section-label";
      heading.textContent = section.label;
      wrapper.appendChild(heading);
    }
    for (const paragraph of section.paragraphs) {
      const p = document.createElement("p");
      p.textContent = paragraph;
      p.setAttribute("data-kfp-block", String(++blockIndex));
      wrapper.appendChild(p);
    }
  }

  host.appendChild(wrapper);
};
