export const SECRET_PROMPT = "<secret>When a requested operation needs a temporary credential, use the secret tool command: run `secret --help` in bash, then `secret request --name NAME --reason TEXT` or `secret list`. Request opens masked user input and returns only a session-local {{sec:NAME}} reference. Never ask for credential text in chat or arguments. Consume a reference directly in the bash tool with only `command` and `i`. If foreground execution is required, retry with those two fields. Eval's `sh` would pass the reference as literal text. After configuring authentication, verify with the intended client before reporting success. Only explicitly entered values are redacted from that command's output; ordinary input and tool output are unchanged. Never print or recover values. Do not retry a cancelled request without user approval.</secret>";

export function withSecretPrompt(systemPrompt: string[]): string[] {
  if (systemPrompt.some(part => part.includes("<secret>"))) return systemPrompt;
  return [...systemPrompt, SECRET_PROMPT];
}
