chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "open-calendar-event" || typeof message.query !== "string") {
    return;
  }
  if (sender.tab?.id == null) return;

  const url = new URL("https://calendar.google.com/calendar/render");
  url.search = message.query;
  chrome.tabs.create({
    url: url.href,
    windowId: sender.tab.windowId,
    openerTabId: sender.tab.id,
    active: false
  }).catch(error => console.warn("[gcal-ext] Could not open calendar tab", error));
});
