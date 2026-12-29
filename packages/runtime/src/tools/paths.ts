import { posix } from "node:path";

export function globName(name: string): string {
  return "name:" + name.toLowerCase();
}

export function pathMatcher(rules: readonly string[]) {
  const patterns = rules.map(rule =>
    rule.replace(/(?:\/\*\*)+$/, "").split("/")
      .map(part => part === "**" ? part : globName(part))
      .join("/"),
  );
  return (path: string) => patterns.some(pattern => posix.matchesGlob(path, pattern));
}

export function validPathPart(name: string): boolean {
  if (/^\.(git|arcbase)$/i.test(name)) return false;
  if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) return false;
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) return false;
  if (process.platform === "win32" && name.includes("~")) return false;
  return true;
}
