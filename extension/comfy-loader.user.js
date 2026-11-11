// ==UserScript==
// @name         ComfyUI MCP - loader
// @namespace    comfyui-mcp-local
// @version      1.0.0
// @description  Pobiera aktualny kod integracji z lokalnego MCP przy otwarciu strony.
// @match        http://*/*
// @match        https://*/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const isComfyUI = Boolean(unsafeWindow.comfyAPI?.app?.app ||
    (document.getElementById('vue-app') && /ComfyUI/i.test(document.title)));
  if (!isComfyUI) return false;

  const url = 'http://127.0.0.1:37861/extension/comfy.user.js';
  const fail = message => console.error('[ComfyUI MCP loader]', message);

  GM_xmlhttpRequest({
    method: 'GET',
    url: `${url}?t=${Date.now()}`,
    headers: { 'Cache-Control': 'no-cache' },
    anonymous: true,
    timeout: 5000,
    onload(response) {
      if (response.status !== 200) return fail(`HTTP ${response.status}`);
      try {
        unsafeWindow.Function(`${response.responseText}\n//# sourceURL=${url}`)();
      } catch (error) {
        fail(error);
      }
    },
    onerror: () => fail('Lokalny serwer MCP jest niedostępny.'),
    ontimeout: () => fail('Przekroczono czas pobierania skryptu.'),
    onabort: () => fail('Przerwano pobieranie skryptu.')
  });
})();
