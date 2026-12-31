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
  if (/^\.(git|arcbase|ssh|aws|npmrc|netrc|git-credentials|pypirc|docker|kube|env(?:\..*)?)$/i.test(name)) return false;
  if (/^_netrc$|\.(pem|key|p12|pfx)$/i.test(name)) return false;
  if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) return false;
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) return false;
  if (process.platform === "win32" && name.includes("~")) return false;
  return true;
}

export function restrictedPathMatcher(rules: readonly string[]) {
  const denied = pathMatcher(rules);
  return (name: string) => {
    let candidate = "";
    for (const part of name.split("/")) {
      if (!validPathPart(part)) return true;
      candidate += (candidate ? "/" : "") + globName(part);
      if (denied(candidate)) return true;
    }
    return false;
  };
}
