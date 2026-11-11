// ==UserScript==
// @name         ComfyUI MCP - loader
// @namespace    comfyui-mcp-local
// @version      1.1.0
// @description  Pobiera aktualny kod integracji z lokalnego MCP przy otwarciu strony.
// @match        http://*/*
// @match        https://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_cookie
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

  const channel = 'comfyui-mcp:gm';
  const GM_proxy = {
    cookie: typeof GM_cookie === 'undefined' ? null : GM_cookie,
    xmlHttpRequest: GM_xmlhttpRequest
  };

  window.addEventListener('message', async event => {
    const message = event.data;
    if ((event.source !== window && event.source !== unsafeWindow) ||
        event.origin !== location.origin || message?.channel !== channel ||
        message.direction !== 'request' || typeof message.id !== 'string' ||
        typeof message.code !== 'string') return;
    const reply = { channel, direction: 'response', id: message.id };
    try {
      const execute = new Function('GM_proxy',
        `return (async () => { ${message.code}\n })();`);
      const result = await execute(GM_proxy);
      window.postMessage({ ...reply, ok: true, result }, location.origin);
    } catch (error) {
      window.postMessage({ ...reply, ok: false,
        error: { name: error?.name || 'Error', message: error?.message || String(error) }
      }, location.origin);
    }
  });

  // Passed to dynamic JS as a function argument, not stored in the DOM.
  function gmEval(code, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const cleanup = () => {
        clearTimeout(timer);
        window.removeEventListener('message', receive);
      };
      const receive = event => {
        const message = event.data;
        if ((event.source !== window && event.source !== unsafeWindow) ||
            event.origin !== location.origin || message?.channel !== channel ||
            message.direction !== 'response' || message.id !== id) return;
        cleanup();
        if (message.ok) resolve(message.result);
        else reject(Object.assign(new Error(message.error?.message), {
          name: message.error?.name || 'Error'
        }));
      };
      const timer = setTimeout(() => {
        cleanup(); reject(new Error('GM proxy timeout'));
      }, timeout);
      window.addEventListener('message', receive);
      window.postMessage({ channel, direction: 'request', id, code }, location.origin);
    });
  }

  GM_xmlhttpRequest({
    method: 'GET',
    url: `${url}?t=${Date.now()}`,
    headers: { 'Cache-Control': 'no-cache' },
    anonymous: true,
    timeout: 5000,
    onload(response) {
      if (response.status !== 200) return fail(`HTTP ${response.status}`);
      try {
        unsafeWindow.Function('gmEval',
          `${response.responseText}\n//# sourceURL=${url}`)(gmEval);
      } catch (error) {
        fail(error);
      }
    },
    onerror: () => fail('Lokalny serwer MCP jest niedostępny.'),
    ontimeout: () => fail('Przekroczono czas pobierania skryptu.'),
    onabort: () => fail('Przerwano pobieranie skryptu.')
  });
})();
