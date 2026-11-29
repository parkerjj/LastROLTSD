export async function copyText(doc: Document, text: string): Promise<boolean> {
  try {
    const clipboard = doc.defaultView?.navigator.clipboard;
    if (clipboard?.writeText) {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // Use the selection-based fallback when clipboard access is denied.
  }

  if (typeof doc.execCommand !== "function") return false;
  const fallback = doc.createElement("textarea");
  fallback.value = text;
  fallback.style.position = "fixed";
  fallback.style.opacity = "0";
  fallback.setAttribute("readonly", "");
  doc.body.append(fallback);
  try {
    fallback.select();
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    fallback.remove();
  }
}
