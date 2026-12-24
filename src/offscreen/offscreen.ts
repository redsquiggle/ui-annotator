// Service workers have no clipboard, so the "copy-all" shortcut writes through this hidden page.
// It never has focus, which rules out navigator.clipboard; execCommand still works here.
chrome.runtime.onMessage.addListener((message: { type?: unknown; text?: unknown }, _sender, respond) => {
  if (message.type !== "clipboard" || typeof message.text !== "string") return false;
  const field = document.createElement("textarea");
  field.value = message.text;
  document.body.append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  respond(copied ? { ok: true } : { ok: false, message: "the browser refused the clipboard write" });
  return false;
});
