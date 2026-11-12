# ComfyUI MCP proxy

Minimalna podstawa TypeScript. Poprzednia implementacja pozostaje w historii Git.

## Uruchomienie

```powershell
cd E:\mpc\confyui
npm ci
npm run build
npm start
```

MCP używa Streamable HTTP: `http://127.0.0.1:37861/mcp`.
Opcjonalnie ustaw `COMFY_MCP_PORT`. Serwer i proxy nasłuchują wyłącznie na `127.0.0.1`.

## Narzędzia

| Narzędzie | Argumenty | Działanie |
|---|---|---|
| `connect` | `url` | GET z limitem 10 s, następnie nowy lokalny reverse proxy na wolnym porcie i otwarcie domyślnej przeglądarki. Zwraca krótkie `session_id` i `proxy_url`. |
| `status` | opcjonalne `session_id` | Informacje o jednej sesji lub lista wszystkich. Bez wartości cookies i poświadczeń. |
| `disconnect` | `session_id` | Zamyka proxy, HTTP i WebSocket, usuwa sesję oraz cookies. Backend działa dalej. |

Przykład: `connect({"url":"http://127.0.0.1:8189/"})`.

Każda odpowiedź HTTP, także 401, 403 i przekierowanie do logowania, potwierdza osiągalność. Sprawdzenie nie śledzi przekierowań i nie próbuje rozpoznawać ComfyUI. Błąd sieci, TLS lub timeout zwraca `BACKEND_UNREACHABLE`, bez tworzenia proxy.

Ponowny `connect` dla tego samego znormalizowanego URL tworzy nową sesję na innym porcie i usuwa poprzednią po udanym uruchomieniu proxy oraz przeglądarki. Błąd sprawdzenia lub otwarcia przeglądarki zachowuje poprzednią sesję. Stare i nieznane ID zwracają `SESSION_NOT_FOUND`. Nie ma historii wygasłych sesji. Operacje tworzenia i zamykania są kolejkowane. Klienci MCP współdzielą rejestr w jednym procesie. Restart procesu usuwa sesje.

## Proxy i cookies

`httpxy` strumieniuje HTTP i WebSocket, w tym uploady, pliki binarne i odpowiedzi Range. HTTPS backendu jest szyfrowane, ale certyfikat nie jest weryfikowany (także podczas sprawdzania adresu i handshake WSS). Certyfikaty samopodpisane, wygasłe i z inną nazwą hosta są akceptowane. Ustawienie dotyczy tylko połączeń naszego proxy, bez zmiany globalnej konfiguracji TLS. Lokalny adres pozostaje HTTP. Przekierowania do tej samej bazy backendu są przepisywane na adres proxy. Przekierowania do zewnętrznego logowania pozostają zewnętrzne.

Każda sesja ma własny pamięciowy `tough-cookie` CookieJar. Zdarzenia odpowiedzi HTTP i handshake WebSocket zbierają `Set-Cookie`, także HttpOnly, Secure, wygasanie i usuwanie. Proxy dokłada właściwe cookies do kolejnych requestów. `requestHeaders(url)` jest wewnętrznym punktem wykorzystania tego samego magazynu przez przyszłe operacje MCP na zasobach, ograniczonym do originu sesji.

Cookies upstreamu nie są zapisywane w przeglądarce. Obce cookies localhost nie są przekazywane do backendu. Dzięki temu różne porty localhost nie mieszają sesji. Ostatni nagłówek `Authorization` otrzymany od przeglądarki jest zapamiętywany w pamięci danej sesji. Kolejne żądania HTTP, handshake WebSocket oraz wewnętrzne `requestHeaders(url)` korzystają z niego automatycznie. Nowy nagłówek zastępuje poprzedni. `disconnect`, zastąpienie sesji i restart procesu usuwają poświadczenia. Status zwraca wyłącznie `authorization_present`, bez wartości nagłówka.

Basic Auth: odpowiedź `401` i `WWW-Authenticate` przechodzą do przeglądarki, która może wyświetlić standardowe okno logowania. Po pierwszym żądaniu z `Authorization: Basic ...` proxy zapamiętuje poświadczenia. Przyszłe operacje MCP na zasobach mają otrzymywać cookies oraz Authorization przez wewnętrzne `requestHeaders(url)`, które dopuszcza wyłącznie origin backendu sesji. Nie ma jeszcze publicznego narzędzia MCP do takich requestów.

To obsługuje cookies serwerowe. Logowanie wymagające czytania lub ustawiania cookies przez JS, OAuth, captcha, bezwzględne adresy w HTML i wymagania secure context mogą wymagać dalszej integracji. Nie ma jeszcze injectingu, mostu przeglądarki, heartbeat ani operacji na grafach. Status potwierdza istnienie proxy, nie obecność otwartej karty. Nie ma automatycznego wykrywania zamknięcia przeglądarki.

## Kod

- `src/index.ts`: uruchomienie i zamknięcie procesu.
- `src/mcp.ts`: trzy narzędzia oraz transport HTTP.
- `src/sessions.ts`: sprawdzenie adresu i cykl życia sesji.
- `src/proxy.ts`: reverse proxy, WebSocket i magazyn cookies.

Kontrole: `npm run check`, `npm test`, `npm run build`.

`test/fixtures/backend-key.pem` i `backend-cert.pem` są publicznymi danymi testowymi, wyłącznie do lokalnego testu niezaufanego HTTPS/WSS i Basic Auth.
