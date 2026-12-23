// A content script that calls itself something else, as bundlers do.
function namedScript(n) {
  return n + 1;
}
setInterval(() => namedScript(1), 50);
//# sourceURL=webpack://named/content.js
