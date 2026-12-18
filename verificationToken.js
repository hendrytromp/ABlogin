import { parse, serialize } from "parse5";

export function extractVerificationToken(appStateHtml) {
  const tokenIndicator = "value&q;:&q;";
  const tokenStart = appStateHtml?.indexOf(tokenIndicator) ?? -1;
  let hiddenToken;
  if (tokenStart !== -1) {
    hiddenToken = appStateHtml.slice(tokenStart + tokenIndicator.length).split("&", 1)[0];
  } else if (appStateHtml) {
    let state;
    try {
      state = JSON.parse(appStateHtml);
    } catch {
      // Unexpected page content is handled by the missing-token response below.
    }
    const pending = [state];
    while (pending.length > 0 && !hiddenToken) {
      const entry = pending.pop();
      if (!entry || typeof entry !== "object") continue;
      const namedEntry = entry.__RequestVerificationToken;
      const candidate = typeof namedEntry === "string" ? namedEntry : namedEntry?.value;
      const token = candidate ?? (entry.name === "__RequestVerificationToken" ? entry.value : undefined);
      if (typeof token === "string" && token.trim()) {
        hiddenToken = token;
      } else {
        pending.push(...Object.values(entry));
      }
    }
  }
  return hiddenToken;
}


export function readVerificationFields(html) {
  const document = parse(html);
  let appStateNode;
  let verificationInput;
  const walk = (node) => {
    if (!appStateNode && node.attrs?.some(({ name, value }) => name === "id" && value === "my-app-state")) {
      appStateNode = node;
    }
    if (!verificationInput && node.tagName === "input" && node.attrs.some(
      ({ name, value }) => name === "name" && value === "__RequestVerificationToken",
    )) {
      verificationInput = node;
    }
    if (appStateNode && verificationInput) return;
    for (const child of (node.content || node).childNodes || []) {
      walk(child);
      if (appStateNode && verificationInput) break;
    }
  };
  walk(document);
  return {
    appStateHtml: appStateNode ? serialize(appStateNode) : null,
    inputValue: verificationInput?.attrs.find(({ name }) => name === "value")?.value,
    hasVerificationInput: Boolean(verificationInput),
  };
}
