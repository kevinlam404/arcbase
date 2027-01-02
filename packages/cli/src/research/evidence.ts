import type { AgentLoopOptions } from "@arcbase/runtime";
import { sensitive } from "./safety.js";
import { documentPage } from "./sources.js";

interface Document {
  version: string;
  location: string;
  text: string;
  local: boolean;
  pages: Map<number, string>;
}

interface Citation {
  document: Document;
  passage: string;
  offset: number;
  values: ReadonlySet<number>;
}

function citedValues(text: string, start: number, end: number) {
  const values = new Set<number>();
  const token = /(?<![\p{L}\d.,+\u2212-])[-+]?\d+(?:\.\d+)?(?![\p{L}\d]|[.,]\d)/gu;
  token.lastIndex = start;
  for (const match of text.matchAll(token)) {
    if (match.index + match[0].length > end) break;
    values.add(Number(match[0]));
  }
  return values;
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function sentences({ document, passage, offset }: Citation) {
  const before = document.text.slice(0, offset).trimEnd();
  const tail = normalize(document.text.slice(offset, offset + 1024));
  const found: string[] = [];
  for (const match of tail.matchAll(/.+?(?:[.!?](?=\s|$)|$)/gu)) {
    if (match.index >= passage.length) break;
    if (match.index === 0 && before && !/[.!?]$/.test(before)) continue;
    const sentence = match[0].trim();
    if (!sentence || /[\[\]]/.test(sentence) || sentence.split(/\s+/).length > 20) continue;
    const end = match.index + match[0].length;
    if (end <= passage.length || (end === passage.length + 1 && /[.!?]$/.test(sentence))) found.push(sentence);
  }
  return found;
}

function statement(claim: string, citation: Citation) {
  const { passage } = citation;
  const mention = /^(?:The (?:abstract|source) mentions )?([\p{L}]{4,})\.?$/u.exec(claim);
  if (mention && passage.split(/[^\p{L}]+/u).includes(mention[1]!)) return "The source mentions " + mention[1] + ".";
  const prefix = normalize(claim).replace(/^["“](.*)["”]$/u, "$1").replace(/[.!?]$/, "");
  if (!prefix) return;
  const matches = sentences(citation).filter(sentence =>
    sentence.startsWith(prefix) && /^(?:$|\s|[.,!?])/.test(sentence.slice(prefix.length)));
  if (matches.length === 1) return matches[0];
}

function citationResult(id: string, entry: Citation) {
  const lines = sentences(entry).map(sentence => sentence + " [" + id + "]");
  if (lines.length === 1) return { citation: id, reportLine: lines[0]! };
  if (lines.length) return { citation: id, reportLines: lines };
  return { citation: id, guidance: "For a text finding, cite a complete sentence of at most 20 words." };
}

export function createEvidence() {
  const documents = new Map<string, Document>();
  const citations = new Map<string, Citation>();
  const calculations = new Set<string>();
  let serial = 0;
  let revision = 0;

  function invalidate(id: string) {
    const document = documents.get(id);
    documents.delete(id);
    for (const [key, citation] of citations) {
      if (citation.document === document) citations.delete(key);
    }
  }

  function save(id: string, location: string, text: string, offset: number, local = false) {
    if (documents.get(id)?.text !== text) invalidate(id);
    const page = documentPage(text, offset);
    if (!page) return;
    const document = documents.get(id) ?? { location, text, local, version: String(++revision), pages: new Map<number, string>() };
    document.pages.set(offset, page.untrustedText);
    documents.set(id, document);
    return page;
  }

  function readPage(path: string, text: string, offset: number) {
    if (sensitive(path) || sensitive(text) || /[\x00-\x1f\u202a-\u202e]/.test(path)) {
      invalidate(path);
      return "Sensitive result withheld.";
    }
    return save(path, path, text, offset, true) ?? "Invalid page offset.";
  }

  function cite(id: string, input: string) {
    const document = documents.get(id);
    const passage = normalize(input);
    if (!document || passage.length < 12) return "Read the source and supply an exact passage.";
    const pattern = passage.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+");
    for (const [start, page] of document.pages) {
      const match = new RegExp(pattern, "u").exec(page);
      if (!match) continue;
      const offset = start + match.index;
      for (const [key, entry] of citations) {
        if (entry.document === document && entry.offset === offset && entry.passage === passage) return citationResult(key, entry);
      }
      if (citations.size >= 24) return "Citation limit reached.";
      const citation = "S" + ++serial;
      const values = citedValues(document.text, offset, offset + match[0].length);
      const entry = { document, passage, offset, values };
      citations.set(citation, entry);
      return citationResult(citation, entry);
    }
    return "Use an exact passage from a page you retrieved.";
  }

  function check(report: string) {
    const text = report.trim();
    if (!text || sensitive(text) || /https?:|[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e]/i.test(text)) {
      return "Remove links and sensitive content.";
    }
    const used = new Map<string, Citation>();
    if (["DECLINED", "INSUFFICIENT_EVIDENCE"].includes(text) || /^Clarify [^.!?\n[\]]{1,180}\?$/.test(text)) {
      return { lines: [text], used };
    }
    const lines: string[] = [];
    const copied = new Map<string, number>();
    for (const line of text.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      if (lines.length >= 24) return "Limit the report to 24 findings.";
      const match = /^([^\[\]]{3,400}?)((?:\s+\[S\d+\])+)\.?$/.exec(line);
      if (!match) return "Use one complete source sentence per line with its citation or return INSUFFICIENT_EVIDENCE.";
      const equation = line.replace(/\.$/, "").replace(/\s+[×x]\s+/g, " * ").replace(/\s+/g, " ");
      const calculated = calculations.has(equation);
      let finding: string | undefined;
      for (const key of match[2]!.match(/S\d+/g)!) {
        const citation = citations.get(key);
        if (!citation) return "Unknown or stale citation. Read and cite the current source.";
        used.set(key, citation);
        if (calculated) continue;
        const sentence = statement(match[1]!, citation);
        if (!sentence || (finding && sentence !== finding)) {
          return "Copy the matching reportLine from cite_passage or analyze_data verbatim. Omit headings and commentary.";
        }
        finding = sentence;
        const { location } = citation.document;
        const words = (copied.get(location) ?? 0) + sentence.split(/\s+/).length;
        if (words > 20) return "Limit each source to 20 words. Choose shorter complete sentences.";
        copied.set(location, words);
      }
      lines.push(calculated ? equation : finding + match[2]!);
    }
    return { lines, used };
  }

  const verifyReport: NonNullable<AgentLoopOptions["validateReport"]> = async (report, execute) => {
    const result = check(report);
    if (typeof result === "string") return result;
    const checked = new Set<string>();
    for (const { document } of result.used.values()) {
      const path = document.location;
      if (!document.local || checked.has(path)) continue;
      checked.add(path);
      const read = await execute("read", { path });
      if (!read.success || read.outputError || documents.get(path) !== document) {
        invalidate(path);
        return "Evidence changed or became unavailable. Read and cite the current file.";
      }
    }
  };

  function render(report: string) {
    const result = check(report);
    if (typeof result === "string") throw new Error("Invalid report.");
    const references = Array.from(result.used, ([key, { document, offset }]) =>
      "[" + key + "] " + document.location + " (character " + (offset + 1) + ")");
    return result.lines.join("\n") + (references.length ? "\n\nSources\n" + references.join("\n") : "");
  }

  function validateReport(report: string) {
    const result = check(report);
    if (typeof result === "string") return result;
  }

  const reader = Object.assign(readPage, { version: (path: string) => documents.get(path)?.version });
  return { save, readPage: reader, cite, citations, documents, calculations, verifyReport, validateReport, render };
}
