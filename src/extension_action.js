const actionTitle = chrome.runtime.getManifest().action.default_title;

async function togglePanel({ id }) {
  if (id == null) return;
  let ready = false;
  try {
    ready = await chrome.tabs.sendMessage(id, "tel-batch-toggle", { frameId: 0 });
  } catch {
    // A different site or a Telegram tab loaded before the extension update has no bridge.
  }
  await Promise.allSettled([
    chrome.action.setBadgeBackgroundColor({ tabId: id, color: "#000000" }),
    chrome.action.setBadgeText({ tabId: id, text: ready ? "" : "!" }),
    chrome.action.setTitle({ tabId: id, title: ready ? actionTitle : "Abra ou atualize o Telegram Web" }),
  ]);
}

chrome.action.onClicked.addListener(togglePanel);
