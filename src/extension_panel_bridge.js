(() => {
  let panel;
  let pendingToggle = false;
  document.addEventListener("tel-batch-ready", ({ target }) => {
    if (target?.id !== "tel-batch-root") return;
    panel = target;
    panel.setAttribute("data-toolbar-launcher", "");
    const manifest = chrome.runtime.getManifest();
    panel.setAttribute("data-extension-version", manifest.version_name || manifest.version);
    panel.dispatchEvent(new Event("tel-batch-build"));
    if (pendingToggle) panel.dispatchEvent(new Event("tel-batch-toggle"));
    pendingToggle = false;
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message !== "tel-batch-toggle" || sender.id !== chrome.runtime.id) return;
    if (panel?.isConnected) panel.dispatchEvent(new Event("tel-batch-toggle"));
    else pendingToggle = !pendingToggle;
    respond(true);
  });
})();
