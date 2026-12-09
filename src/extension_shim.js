// Userscript managers expose the page window as unsafeWindow; in a MAIN-world content script it is just window.
window.unsafeWindow = window;
