// ==UserScript==
// @name         ComfyUI MCP
// @namespace    comfyui-mcp-local
// @version      0.0.0
// @description  Minimalny skrypt integracji ComfyUI z lokalnym MCP.
// @match        http://*/*
// @match        https://*/*
// @updateURL    http://127.0.0.1:37861/extension/comfy.meta.js
// @downloadURL  http://127.0.0.1:37861/extension/comfy.user.js
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const isComfyUI = Boolean(window.comfyAPI?.app?.app ||
    (document.getElementById('vue-app') && /ComfyUI/i.test(document.title)));
  if (!isComfyUI) return false;

  console.log('[ComfyUI MCP] Userscript uruchomiony w ComfyUI.');
})();
