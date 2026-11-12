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
| `status` | opcjonalne `session_id` | Informacje o jednej sesji lub lista wszystkich, ze ścieżką `reverse_proxy_log_path`. Bez wartości cookies i poświadczeń. |
| `disconnect` | `session_id` | Zamyka proxy, HTTP i WebSocket, usuwa sesję oraz cookies. Backend działa dalej. |

Przykład: `connect({"url":"http://127.0.0.1:8189/"})`.

Każda odpowiedź HTTP, także 401, 403 i przekierowanie do logowania, potwierdza osiągalność. Sprawdzenie nie śledzi przekierowań i nie próbuje rozpoznawać ComfyUI. Błąd sieci, TLS lub timeout zwraca `BACKEND_UNREACHABLE`, bez tworzenia proxy.

Ponowny `connect` dla tego samego znormalizowanego URL tworzy nową sesję na innym porcie i usuwa poprzednią po udanym uruchomieniu proxy oraz przeglądarki. Błąd sprawdzenia lub otwarcia przeglądarki zachowuje poprzednią sesję. Stare i nieznane ID zwracają `SESSION_NOT_FOUND`. Nie ma historii wygasłych sesji. Operacje tworzenia i zamykania są kolejkowane. Klienci MCP współdzielą rejestr w jednym procesie. Restart procesu usuwa sesje.

## Proxy i cookies

`httpxy` strumieniuje HTTP i WebSocket, w tym uploady, pliki binarne i odpowiedzi Range. HTTPS backendu jest szyfrowane, ale certyfikat nie jest weryfikowany (także podczas sprawdzania adresu i handshake WSS). Certyfikaty samopodpisane, wygasłe i z inną nazwą hosta są akceptowane. Ustawienie dotyczy tylko połączeń naszego proxy, bez zmiany globalnej konfiguracji TLS. Lokalny adres pozostaje HTTP. Przekierowania do tej samej bazy backendu są przepisywane na adres proxy. Przekierowania do zewnętrznego logowania pozostają zewnętrzne.

Każda sesja ma własny pamięciowy `tough-cookie` CookieJar. Zdarzenia odpowiedzi HTTP i handshake WebSocket zbierają `Set-Cookie`, także HttpOnly, Secure, wygasanie i usuwanie. Proxy dokłada właściwe cookies do kolejnych requestów. `requestHeaders(url)` jest wewnętrznym punktem wykorzystania tego samego magazynu przez przyszłe operacje MCP na zasobach, ograniczonym do originu sesji.

Cookies upstreamu nie są zapisywane w przeglądarce. Obce cookies localhost nie są przekazywane do backendu. Dzięki temu różne porty localhost nie mieszają sesji. Ostatni nagłówek `Authorization` otrzymany od przeglądarki jest zapamiętywany w pamięci danej sesji. Kolejne żądania HTTP, handshake WebSocket oraz wewnętrzne `requestHeaders(url)` korzystają z niego automatycznie. Nowy nagłówek zastępuje poprzedni. `disconnect`, zastąpienie sesji i restart procesu usuwają poświadczenia. Status zwraca wyłącznie `authorization_present`, bez wartości nagłówka.

Basic Auth: odpowiedź `401` i `WWW-Authenticate` przechodzą do przeglądarki, która może wyświetlić standardowe okno logowania. Po pierwszym żądaniu z `Authorization: Basic ...` proxy zapamiętuje poświadczenia. Przyszłe operacje MCP na zasobach mają otrzymywać cookies oraz Authorization przez wewnętrzne `requestHeaders(url)`, które dopuszcza wyłącznie origin backendu sesji. Nie ma jeszcze publicznego narzędzia MCP do takich requestów.

To obsługuje cookies serwerowe. Logowanie wymagające czytania lub ustawiania cookies przez JS, OAuth, captcha, bezwzględne adresy w HTML i wymagania secure context mogą wymagać dalszej integracji. Nie ma jeszcze mostu przeglądarki, heartbeat ani operacji na grafach. Status potwierdza istnienie proxy, nie obecność otwartej karty. Nie ma automatycznego wykrywania zamknięcia przeglądarki.

## Injecting

Proxy dodaje do odpowiedzi GET 200 typu `text/html` znacznik `<script type="module" src="/_comfy_mcp/bridge.js"></script>` przed końcem body (lub na końcu dokumentu, gdy nie ma tego znacznika). Ścieżkę obsługuje lokalnie to samo proxy. Skrypt ma na razie wyłącznie `console.log('[ComfyUI MCP] Injected script loaded')` i nie zmienia aplikacji ani grafu.

`responseInterceptor` z `http-proxy-middleware` rozpakowuje skompresowany HTML i przelicza długość odpowiedzi. Tylko wybrane odpowiedzi HTML są buforowane; pliki, filmy, API i WebSocket zachowują normalne strumieniowanie. HTML w kodowaniu innym niż UTF-8/ASCII jest pomijany. Usuwamy nieaktualne walidatory zmodyfikowanego HTML. HTML i skrypt otrzymują `Cache-Control: no-store`; nawigacje HTML nie wysyłają warunków do starego cache backendu.

Źródło skryptu to `extension/bridge.js`; `npm run build` kopiuje je do `dist/extension/bridge.js`, skąd Node czyta je przy każdym żądaniu. Po edycji źródeł wykonaj build i odśwież kartę. Zmiana samego pliku JS nie wymaga restartu Node po buildzie.

CSP pozostaje bez zmian. Polityka dopuszczająca skrypty z tego samego originu pozwala na wczytanie skryptu; bardziej restrykcyjne CSP może go zablokować. Log rozróżnia `html.injected` (z informacją o obecności CSP), `inject.script_served`, `inject.skipped` oraz `inject.error`. Samo pobranie skryptu nie jest jeszcze dowodem wykonania; na tym etapie potwierdzamy je komunikatem w konsoli przeglądarki.

## Kod

- `src/index.ts`: uruchomienie i zamknięcie procesu.
- `src/mcp.ts`: trzy narzędzia oraz transport HTTP.
- `src/sessions.ts`: sprawdzenie adresu i cykl życia sesji.
- `src/proxy.ts`: reverse proxy, WebSocket i magazyn cookies.
- `src/inject.ts`: dodawanie znacznika do HTML i serwowanie skryptu.
- `src/log.ts`: zwięzły log diagnostyczny sesji.

Logi powstają w katalogu tymczasowym systemu: na Windows `%TEMP%\comfyui-mcp\<session_id>.jsonl`. `status` czeka na zapis oczekujących wpisów i zwraca ścieżkę w `reverse_proxy_log_path`, bez wczytywania treści do kontekstu agenta. `connect` wywołuje wewnętrznie tę samą metodę `status(id)`, dlatego zwraca identyczny zestaw pól. Pliki pozostają po rozłączeniu i restarcie i można je dalej czytać po wcześniej zwróconej ścieżce. Nie przechowujemy historii sesji w pamięci. Są materiałem tymczasowym i można je usuwać po zakończeniu diagnostyki.

Log zawiera cykl życia sesji, otwarcie przeglądarki, zmianę Authorization (bez wartości), rozpoczęcie i wynik POST/PUT/PATCH/DELETE oraz innych żądań zmieniających dane, nawigacje HTML, przekierowania, odpowiedzi ustawiające cookies, błędy HTTP i proxy, przerwane odpowiedzi oraz połączenie/otwarcie/odrzucenie/zamknięcie WebSocket. Dla żądań podaje identyfikator, metodę, ścieżkę, status, czas trwania i obecność cookies, Authorization oraz standardowego nagłówka CSRF. Parametry URL mają zapisane tylko nazwy. Pomijane są treści requestów, wartości cookies, poświadczenia, tokeny, zwykłe udane GET/HEAD i wiadomości WebSocket.

To diagnostyka ruchu widocznego dla proxy. Błędy JavaScript i stan injectingu w stronie wymagają późniejszego mostu z frontem; obecna wersja nie obserwuje ich bezpośrednio.

Kontrole: `npm run check`, `npm test`, `npm run build`.

`test/fixtures/backend-key.pem` i `backend-cert.pem` są publicznymi danymi testowymi, wyłącznie do lokalnego testu niezaufanego HTTPS/WSS i Basic Auth.
