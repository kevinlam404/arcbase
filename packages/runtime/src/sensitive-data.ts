const credentialPatterns = [
  /npm_[A-Za-z0-9]{30,}/,
  /(?:\b|\\[nrt])(?:_auth(?:Token)?|_password|npm_token|node_auth_token|aws_(?:access_key_id|secret_access_key|session_token|security_token))\\*["']?\s*[:=]\s*\\*["']?[^\s"'\\,}]+/i,
  /(?:\bmachine\s+\S+|\bdefault|\blogin\s+\S+)\s+(?:login\s+\S+\s+)?password\s+\S+/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:\b|\\[nrt])bearer\s+[\w.~+/=-]+/i,
  /(?:\b|\\[nrt])(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret|authorization)\\*["']?\s*[:=]\s*["']?[^\s"',}]+/i,
  /AIza[A-Za-z0-9_-]{35}|(?:\b|\\[nrt])(?:sk-(?:(?:proj|svcacct|admin|ant-api\d+)-)?|xai-)[A-Za-z0-9_-]{24,}/,
  /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|xox[baprs]-[A-Za-z0-9-]{12,}/,
  /(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/,
  /(?:\b|\\[nrt])(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?):\/\/[^:/\s"'<>]+:[^@/\s"'<>]+@/i,
];

export function containsCredential(text: string) {
  return credentialPatterns.some(pattern => pattern.test(text));
}
