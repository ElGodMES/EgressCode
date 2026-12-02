export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isJsonToolText(text: string): boolean {
  if (parseJson(text) !== undefined) return true;
  const documents = text.trim().split(/\n\s*\n/);
  return documents.length > 1 && documents.every((document) => parseJson(document) !== undefined);
}
