import { containsCredential } from "@arcbase/runtime";

export function sensitive(text: string) {
  return containsCredential(text) || /[\w.+-]@[\w.-]{1,253}\.\w+|\b\d{3}[- ]\d{2}[- ]\d{4}\b/.test(text);
}

export function publicQuery(value: string) {
  const query = value.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (query.length < 2 || query.length > 150 || sensitive(query) ||
      /@|:\/\/|%[a-f0-9]{2}|[\p{C}]|(?:\d[ .()-]*){9}/iu.test(query)) return;
  return query;
}
