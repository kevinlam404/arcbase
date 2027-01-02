import type { CommandSandbox, ToolRegistration } from "@arcbase/runtime";
import { publicQuery, sensitive } from "./safety.js";
import { runIsolated } from "./sandbox.js";

const indexes = ["wikipedia", "pubmed", "arxiv", "semantic_scholar"];
const webHosts = new Set(["www.nasa.gov", "www.nih.gov", "www.who.int", "www.cdc.gov", "www.nist.gov", "www.noaa.gov"]);
const wikipedia = "https://en.wikipedia.org/w/api.php?format=json&formatversion=2&action=query&";
const europe = "https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&pageSize=5&resultType=core&query=";
const scholar = "https://api.semanticscholar.org/graph/v1/paper/search?limit=5&fields=title,year,abstract&query=";

interface Source {
  title: string;
  url: string;
  text?: string;
  page?: string;
  pdf?: string;
}

function plain(text: string) {
  return text.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]{1,1024}>/g, " ").replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"').replaceAll("&#39;", "'").replace(/\s+/g, " ").trim();
}

async function download(url: string, signal: AbortSignal, pdf = false, key?: string) {
  const limit = pdf ? 8 * 1024 * 1024 : 1024 * 1024;
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: "error", credentials: "omit",
    headers: {
      "User-Agent": "arcbase/0.1 (research harness)",
      ...(key && url.startsWith("https://api.search.brave.com/") && { "X-Subscription-Token": key }),
      ...(url.startsWith(scholar) && process.env.SEMANTIC_SCHOLAR_API_KEY &&
        { "x-api-key": process.env.SEMANTIC_SCHOLAR_API_KEY }),
    },
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Source unavailable.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new Error("Oversized source.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = Buffer.concat(chunks);
  if (pdf && !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("Invalid PDF.");
  return bytes;
}

async function search(index: string, query: string, signal: AbortSignal, key?: string): Promise<Source[]> {
  const q = encodeURIComponent(query);
  const found: Source[] = [];
  if (index === "arxiv") {
    const xml = (await download("https://export.arxiv.org/api/query?search_query=all%3A" + q + "&start=0&max_results=5", signal)).toString();
    for (const [entry] of xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)) {
      const id = entry.match(/<id>https?:\/\/arxiv\.org\/abs\/([\w.-]+\/?\d+(?:v\d+)?)<\/id>/)?.[1];
      if (id && !id.includes("..")) found.push({
        title: plain(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? id),
        url: "https://arxiv.org/abs/" + id, pdf: "https://arxiv.org/pdf/" + id,
        text: plain(entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? ""),
      });
    }
  } else if (index === "pubmed") {
    const result = JSON.parse((await download(europe + encodeURIComponent("SRC:MED AND (" + query + ")"), signal)).toString());
    for (const paper of result.resultList.result.slice(0, 5)) {
      if (/^\d+$/.test(paper.pmid) && paper.abstractText) found.push({
        title: paper.title + " (" + paper.pubYear + ")", url: "https://pubmed.ncbi.nlm.nih.gov/" + paper.pmid + "/",
        text: plain(paper.abstractText),
      });
    }
  } else if (index === "semantic_scholar") {
    const result = JSON.parse((await download(scholar + q, signal)).toString());
    for (const paper of result.data.slice(0, 5)) {
      if (/^[a-f0-9]{40}$/i.test(paper.paperId) && paper.abstract) found.push({
        title: paper.title + " (" + paper.year + ")", url: "https://www.semanticscholar.org/paper/" + paper.paperId,
        text: plain(paper.abstract),
      });
    }
  } else if (index === "wikipedia") {
    const result = JSON.parse((await download(wikipedia + "list=search&srlimit=5&srsearch=" + q, signal)).toString());
    for (const page of result.query.search.slice(0, 5)) {
      if (Number.isSafeInteger(page.pageid)) found.push({
        title: page.title, url: "https://en.wikipedia.org/?curid=" + page.pageid,
        page: wikipedia + "prop=extracts&explaintext=1&pageids=" + page.pageid,
      });
    }
  } else if (index === "web" && key) {
    const scope = Array.from(webHosts, host => "site:" + host).join(" OR ");
    const result = JSON.parse((await download("https://api.search.brave.com/res/v1/web/search?q=" +
      encodeURIComponent(query + " (" + scope + ")"), signal, false, key)).toString());
    for (const item of result.web.results.slice(0, 10)) {
      const url = new URL(item.url);
      if (url.protocol !== "https:" || !webHosts.has(url.hostname) || url.port || url.username || url.password ||
          url.search || url.hash || sensitive(decodeURIComponent(url.href))) continue;
      found.push({ title: item.title, url: url.href, ...(/\.pdf$/i.test(url.pathname) ? { pdf: url.href } : { page: url.href }) });
    }
  }
  return found.slice(0, 5);
}

export function publicTools(
  save: (id: string, location: string, text: string, offset: number) => void,
  sandbox: () => CommandSandbox | undefined,
): ToolRegistration[] {
  const key = process.env.BRAVE_SEARCH_API_KEY?.trim();
  const sources = new Map<string, Source>();
  const queries = new Map<string, number>();
  const fetched = new Map<string, string>();
  const attempts = new Map<string, number>();
  let searches = 0;
  let retrievals = 0;
  const source = { type: "string", pattern: "^R[0-9]+$" };
  return [{
    name: "search_sources", readOnly: true,
    permitsInput: input => !!publicQuery(String(input.query)),
    description: "Search a public index. Send only public keywords. Returns leads, never evidence. Up to eight distinct searches.",
    properties: { index: { type: "string", enum: key ? [...indexes, "web"] : indexes }, query: { type: "string", minLength: 2, maxLength: 150 } },
    async execute({ index, query }, signal) {
      const term = publicQuery(String(query));
      if (!term) return "Use public keywords only.";
      const fingerprint = index + ":" + term.toLowerCase();
      const prior = queries.get(fingerprint) ?? 0;
      if (prior >= 2 || searches >= 8) return "Repeated search or search limit reached.";
      searches++;
      queries.set(fingerprint, prior + 1);
      const leads = [];
      let results: Source[];
      try {
        results = await search(String(index), term, signal, key);
      } catch {
        signal.throwIfAborted();
        return "Index unavailable or rate limited. Try another index. Do not invent findings.";
      }
      queries.set(fingerprint, 2);
      for (const entry of results) {
        if (typeof entry.title !== "string" || sensitive(entry.title)) continue;
        const id = "R" + (sources.size + 1);
        sources.set(id, entry);
        leads.push({ id, title: entry.title.slice(0, 200), url: entry.url, pdf: !!entry.pdf });
      }
      return { leads };
    },
  }, ...[false, true].map((pdf): ToolRegistration => ({
    name: pdf ? "extract_pdf" : "fetch_source", readOnly: true, awaitCleanup: pdf,
    description: pdf ? "Extract up to 12 PDF pages from a search ID in offline Docker. Cite using the returned ID." :
      "Read the abstract or page for a search ID. Cite using the returned ID.",
    properties: { source, offset: { type: "integer", minimum: 0 } },
    required: ["source"],
    async execute(input, signal) {
      const entry = sources.get(String(input.source));
      if (!entry || (pdf ? !entry.pdf : !entry.page && !entry.text)) return "Choose a search result with this format.";
      const id = String(input.source) + (pdf ? "-pdf" : "");
      let text = fetched.get(id);
      if (!text) {
        const prior = attempts.get(id) ?? 0;
        if (prior >= 2 || retrievals >= 12) return "Retrieval limit reached.";
        attempts.set(id, prior + 1);
        retrievals++;
        text = entry.text;
        if (pdf && entry.pdf) {
          text = await runIsolated(sandbox(), await download(entry.pdf, signal, true), "pdf", signal);
        } else if (entry.page) {
          const page = (await download(entry.page, signal)).toString();
          text = entry.page.startsWith(wikipedia) ? JSON.parse(page).query.pages[0].extract : plain(page);
        }
        if (!text?.trim()) return "No readable text. PDF extraction requires pdftotext in Docker.";
        if (sensitive(text)) return "Sensitive content blocked.";
        fetched.set(id, text);
      }
      const offset = Number(input.offset ?? 0);
      const page = documentPage(text, offset);
      if (!page) return "Invalid page offset.";
      save(id, pdf ? entry.pdf! : entry.url, text, offset);
      return { id, ...page };
    },
  }))];
}

export function documentPage(text: string, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return;
  let end = Math.min(text.length, offset + 3500);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  const more = end < text.length;
  return { offset, untrustedText: text.slice(offset, end), more, ...(more && { nextOffset: end - 200 }) };
}
