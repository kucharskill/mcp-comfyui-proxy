# ComfyUI MCP proxy

Wspólny serwer HTTP oraz lokalny CLI stdio w JavaScript z opisami typów JSDoc. Poprzednia implementacja pozostaje w historii Git.

## Uruchomienie

Wymagany Node.js 24.12 lub nowszy. Node uruchamia źródła JavaScript bezpośrednio, bez kompilatora i procesu budowania. JSDoc opisuje typy dla edytora; walidację danych podczas działania zapewniają istniejące schematy Zod.

```powershell
cd E:\mpc\confyui
npm ci
npm start
```

MCP używa Streamable HTTP: `http://127.0.0.1:37861/mcp`.
Opcjonalnie ustaw `COMFY_MCP_PORT`. Serwer i proxy nasłuchują wyłącznie na `127.0.0.1`.

## Stdio dla agentów

Po `npm ci` zarejestruj lokalny adapter w Codexie:

```powershell
codex mcp add comfyui -- node E:/mpc/confyui/src/stdio.js --local
```

Konfiguracja klienta używa polecenia `node` z bezwzględną ścieżką do `src/stdio.js`; katalog roboczy klienta może być dowolny. `--local` uruchamia za każdym razem CLI z tego checkoutu, bez npm i bez globalnego instalowania paczek. Lokalny skrypt npm to `npm run --silent start:stdio`. Dla dłuższych transferów ustaw w kliencie timeout wywołania na co najmniej 180 sekund (`tool_timeout_sec = 180` w konfiguracji Codexa).

Stdio jest cienkim adapterem protokołu, bez importowania definicji narzędzi i logiki HTTP. Przy starcie oraz każdym `tools/list` pobiera z CLI maszynowy manifest. Zmianę manifestu zgłasza standardowym `notifications/tools/list_changed`; klient decyduje, kiedy ponownie pobierze listę. `ping` obsługuje lokalnie SDK. Samo odkrywanie narzędzi nie tworzy sesji ani nie uruchamia HTTP. Nazwy, opisy i schematy pochodzą wyłącznie z `src/tools.js`. CLI generuje manifest przez ten sam SDK co HTTP, bez parsowania helpa i powielania schematów.

`tools/call` uruchamia nowy proces CLI, przekazuje nazwę narzędzia i argumenty JSON przez stdin, następnie zwraca wynik MCP. CLI waliduje argumenty tym samym SDK przed próbą uruchomienia HTTP. Pierwsze poprawne wywołanie, także `status`, sprawdza `GET /health`, w razie braku nasłuchu uruchamia niezależny proces HTTP i czeka na gotowość. Właściwa operacja, w tym obsługa lokalnych plików workflow, wykonuje się wyłącznie przez HTTP. Wynik domenowy zachowuje oryginalne `content` i `isError`. Błąd uruchomienia CLI lub niepoprawny JSON odpowiedzi jest błędem narzędzia, bez ponowienia operacji. Timeout procesu CLI wynosi 180 sekund.

Bez `--local` adapter wykonuje każde odpytanie manifestu i każde zlecenie przez `npx -y --prefer-online <package.json.name>@latest`. npm sprawdza aktualność i wykorzystuje własny cache. Błędy npm są raportowane; nie przełączamy się po cichu na lokalne źródła. Ten tryb wymaga opublikowanej paczki. Obecny projekt jest nadal prywatny i nieopublikowany, dlatego lokalna konfiguracja używa `--local`.

Nowe procesy CLI mogą używać aktualnego kodu bez restartu adaptera ani klienta MCP. Działający HTTP zachowuje załadowany kod, sesje, autoryzację i skrypt przeglądarki do zakończenia procesu. Zgodne wersje CLI i HTTP współpracują na podstawie `protocol_version`, niezależnie od wersji npm. Nowy HTTP uruchomiony po wyłączeniu poprzedniego pochodzi z bieżącego CLI. Nie zastępujemy działającego HTTP przy aktualizacji; nowe narzędzie nieobsługiwane przez starszy HTTP może do tego czasu zwrócić błąd. Zmiana kodu samego adaptera wymaga jego ponownego uruchomienia.

## CLI

Punkt wejścia paczki `comfyui-mcp` prowadzi do `src/cli.js`. Bez argumentów albo z `mcp` uruchamia adapter stdio. Przykłady lokalne:

```powershell
node src/cli.js mcp --local
node src/cli.js --tool-manifest
'{}' | node src/cli.js --execute-tool status
node src/cli.js --version
```

`--tool-manifest` zwraca JSON z listą narzędzi i ich schematami bez HTTP. `--execute-tool NAME` czyta jeden obiekt argumentów JSON ze stdin i zwraca wynik MCP jako JSON. `--version` zwraca wersję z `package.json`. Diagnostyka procesu nie trafia do stdout protokołu.

Wiele CLI współdzieli jeden proces HTTP na wybranym porcie. Równoczesne próby startu rozstrzyga zajęcie portu, bez dodatkowego pliku blokady lub rejestru PID. HTTP działa dalej po zamknięciu CLI i agenta. Log procesu znajduje się w `%TEMP%\comfyui-mcp-runtime\http-<port>.log`; jest oddzielny od logów sesji proxy. CLI nie przekazuje tych logów na stdout, które służy wyłącznie protokołowi MCP.

HTTP wyłącza się po 30 minutach bezczynności, zamykając proxy i WebSockety oraz zapominając sesje, autoryzację i ID workflow. Nie zatrzymuje backendu ani renderowania. Poprawne wywołanie narzędzia zeruje licznik na początku i po zakończeniu, także gdy operacja zwróci błąd. W przeglądarce licznik zerują żądania modyfikujące (np. run, zapis, upload), nawigacja HTML i pobrania `/view`. Automatyczne odpytywanie przez GET, skrypty statyczne, focus, inwentaryzacja zakładek i ping/pong nie zerują licznika. Samo `initialize`, `tools/list`, `ping` i `/health` także go nie podtrzymują. Nie ma osobnej blokady dla trwającego uploadu. Kolejne polecenie przez stdio uruchomi HTTP ponownie, ale stare ID dadzą `SESSION_NOT_FOUND` albo `WORKFLOW_NOT_FOUND`; potrzebny jest nowy `connect`.

`/health` zwraca nazwę, wersję paczki, `protocol_version` i PID serwera. CLI sprawdza nazwę, zgodność protokołu i PID. Obcy listener, brak wersji protokołu lub jej niezgodność daje `HTTP_SERVER_INCOMPATIBLE`; brak odpowiedzi zajętego portu daje `HTTP_SERVER_UNRESPONSIVE`. CLI nie zabija ani nie zastępuje takiego procesu. Timeout uruchamiania daje `HTTP_START_FAILED` ze ścieżką logu. Po rzeczywistym zakończeniu HTTP kolejne wywołanie narzędzia może uruchomić nowy proces. Sesje pozostają pamięciowe: po restarcie HTTP potrzebny jest nowy `connect`. Wywołania narzędzi nie są automatycznie ponawiane po błędzie, aby nie powtórzyć uploadu, zapisu lub generowania.

Do lokalnych testów uruchom `test-confy-server.cmd`. Skrypt przygotowuje ComfyUI 0.45.0 przez `uvx` w `%TEMP%\comfyui-test`, z Pythonem 3.12 i zależnościami CPU, bez Managera i wag modeli. Pliki pomocnicze instalatora trafiają do `%TEMP%\comfyui-test-setup`. Następnie uruchamia serwer na `http://127.0.0.1:8189/`. Pierwsze uruchomienie pobiera źródła i zależności; kolejne korzystają z gotowego środowiska. Po usunięciu katalogu przez czyszczenie TEMP to samo polecenie odtwarza instalację. Cache pakietów obsługuje istniejąca konfiguracja uv. Wymagane są `uvx` i `git` dostępne jako polecenia. Zamknięcie serwera: Ctrl+C. Skrypt nie uruchamia MCP ani nie zmienia jego połączeń.

## Narzędzia

| Narzędzie | Argumenty | Działanie |
|---|---|---|
| `connect` | `url` | GET z limitem 10 s, następnie nowy lokalny reverse proxy na wolnym porcie i otwarcie domyślnej przeglądarki. Zwraca krótkie `session_id` i `proxy_url`. |
| `status` | opcjonalne `session_id` | Informacje o jednej sesji lub lista wszystkich, ze ścieżką `reverse_proxy_log_path`. Bez wartości cookies i poświadczeń. |
| `backend_status` | opcjonalne `session_id` | Zadania przyjęte przez proxy danej sesji, także Run kliknięty w UI. Aktywne i zakończone w ostatnich 12 godzinach; zakończone wyniki są cache'owane. |
| `backend_history` | opcjonalne `session_id` | Wszystkie zadania backendów, także spoza sesji proxy: aktywne i zakończone w ostatnich 12 godzinach. |
| `backend_node_info` | `session_id`, opcjonalnie `query` albo `node_type` | Wyszukiwanie typów węzłów lub pełna natywna definicja jednego typu, z parametrami i listami dostępnych modeli. Wyszukiwanie ma `offset` i `limit`. |
| `backend_inputs_list` | `session_id` | Oryginalna lista inputów backendu, z adresem proxy i `root_only` ustalanym na podstawie zwróconych ścieżek. Bez dodatkowej rekurencji i skanowania workflow. |
| `backend_workflow_list` | `session_id` | Rekurencyjna lista zapisanych plików Workflow JSON, ze ścieżkami, rozmiarami i datami, bez pobierania grafów. |
| `backend_upload` | `session_id`, `file`, opcjonalnie `name` | Wysyła lokalny plik wyłącznie do głównego input/. Zwraca faktyczne `path`, `type` i liczbę bajtów; kolizje obsługuje backend. |
| `backend_download` | `session_id`, `path`, `file`, opcjonalnie `type` | Pobiera input/output/temp do lokalnego pliku. Domyślnie input; bez nadpisywania istniejącego pliku. |
| `disconnect` | `session_id` | Zamyka proxy, HTTP i WebSocket, usuwa sesję oraz cookies. Backend działa dalej. |
| `workflow_download` | `id`, `file`, opcjonalnie `overwrite` | Aktywuje wskazaną zakładkę i pobiera bieżący Workflow JSON, również niezapisane zmiany. Z plikiem docelowym zwraca zwięzłe podsumowanie. |
| `workflow_upload` | `id`, `file` | Parsuje JSON, waliduje go w interfejsie, następnie aktywuje zakładkę i podmienia graf. Błędy walidacji blokują podmianę. Bez zapisu i generowania. |
| `workflow_new` | `session_id` | Tworzy i aktywuje pusty workflow w ostatnio aktywowanej stronie danej sesji. Zwraca nowe `id`. |
| `workflow_open` | `session_id`, `path` | Otwiera i aktywuje zapisany graf. Jeśli jest już otwarty w sesji, zwraca błąd i jego `id`, bez przełączania zakładki. |
| `workflow_save` | `id`, opcjonalnie `name` | Aktywuje zakładkę i zapisuje graf na backendzie. `name` pozwala zapisać go pod nową nazwą lub ścieżką. |
| `run` | `id` | Aktywuje zakładkę i zleca jedno wykonanie bieżącego grafu. Zwraca potwierdzenie i `prompt_id` lub błędy walidacji, bez czekania na renderowanie. |

Przykład: `connect({"url":"http://127.0.0.1:8189/"})`.

`session_id` identyfikuje połączenie z backendem zwrócone przez `connect`: wybiera serwer oraz jego zapamiętaną autoryzację (cookies/Authorization). Nie jest identyfikatorem workflow. Narzędzia operujące na otwartej zakładce używają zamiast tego krótkiego `id` ze statusu.

Każda odpowiedź HTTP, także 401, 403 i przekierowanie do logowania, potwierdza osiągalność. Sprawdzenie nie śledzi przekierowań i nie próbuje rozpoznawać ComfyUI. Błąd sieci, TLS lub timeout zwraca `BACKEND_UNREACHABLE`, bez tworzenia proxy.

Pierwszy pomyślnie użyty port proxy staje się preferencją dla pary host + port backendu (domyślnie 80 dla HTTP i 443 dla HTTPS). Lista jest zapisywana w `%TEMP%\comfyui-mcp\proxy-ports.json` i odczytywana po restarcie procesu. Ścieżka backendu nie zmienia preferencji. Node próbuje od razu otworzyć nasłuch na preferowanym porcie. Jeśli jest zajęty lub niedostępny, system wybiera wolny port zastępczy. Port zastępczy nie nadpisuje pierwszej preferencji; gdy preferowany znów będzie wolny, kolejne połączenie go wykorzysta. Rzeczywisty adres zawsze zwracają `connect` i `status`. Zajęty port pozostawiamy jego dotychczasowemu procesowi. Usunięcie pliku tymczasowego resetuje zapisane preferencje. Błędy odczytu lub zapisu preferencji trafiają do logu i nie blokują połączenia.

Ponowny `connect` dla tego samego znormalizowanego URL tworzy nową sesję na innym porcie i usuwa poprzednią po udanym uruchomieniu proxy oraz przeglądarki. Błąd sprawdzenia lub otwarcia przeglądarki zachowuje poprzednią sesję. Stare i nieznane ID zwracają `SESSION_NOT_FOUND`. Nie ma historii wygasłych sesji. Operacje tworzenia i zamykania są kolejkowane. Klienci MCP współdzielą rejestr w jednym procesie. Restart procesu usuwa sesje.

## Proxy i cookies

`httpxy` strumieniuje HTTP i WebSocket, w tym uploady, pliki binarne i odpowiedzi Range. HTTPS backendu jest szyfrowane, ale certyfikat nie jest weryfikowany (także podczas sprawdzania adresu i handshake WSS). Certyfikaty samopodpisane, wygasłe i z inną nazwą hosta są akceptowane. Ustawienie dotyczy tylko połączeń naszego proxy, bez zmiany globalnej konfiguracji TLS. Lokalny adres pozostaje HTTP. Przekierowania do tej samej bazy backendu są przepisywane na adres proxy. Przekierowania do zewnętrznego logowania pozostają zewnętrzne.

Każda sesja ma własny pamięciowy `tough-cookie` CookieJar. Zdarzenia odpowiedzi HTTP i handshake WebSocket zbierają `Set-Cookie`, także HttpOnly, Secure, wygasanie i usuwanie. Proxy dokłada właściwe cookies do kolejnych requestów. `requestHeaders(url)` jest wewnętrznym punktem wykorzystania tego samego magazynu przez przyszłe operacje MCP na zasobach, ograniczonym do originu sesji.

Cookies upstreamu nie są zapisywane w przeglądarce. Obce cookies localhost nie są przekazywane do backendu. Dzięki temu różne porty localhost nie mieszają sesji. Ostatni nagłówek `Authorization` otrzymany od przeglądarki jest zapamiętywany w pamięci danej sesji. Kolejne żądania HTTP, handshake WebSocket oraz wewnętrzne `requestHeaders(url)` korzystają z niego automatycznie. Nowy nagłówek zastępuje poprzedni. `disconnect`, zastąpienie sesji i restart procesu usuwają poświadczenia. Status zwraca wyłącznie `authorization_present`, bez wartości nagłówka.

Basic Auth: odpowiedź `401` i `WWW-Authenticate` przechodzą do przeglądarki, która może wyświetlić standardowe okno logowania. Po pierwszym żądaniu z `Authorization: Basic ...` proxy zapamiętuje poświadczenia. Operacje MCP na plikach i stanie backendu wykonują requesty przez własne proxy, które automatycznie dołącza cookies oraz Authorization sesji.

To obsługuje cookies serwerowe. Logowanie wymagające czytania lub ustawiania cookies przez JS, OAuth, captcha, bezwzględne adresy w HTML i wymagania secure context mogą wymagać dalszej integracji. Zamknięcie strony usuwa jej zgłoszone zakładki; heartbeat WebSocket usuwa martwe połączenia, ale nie zamyka sesji proxy.

## Injecting

Proxy dodaje do odpowiedzi GET 200 typu `text/html` znacznik `<script type="module" src="/_comfy_mcp/bridge.js"></script>` przed końcem body (lub na końcu dokumentu, gdy nie ma tego znacznika). Ścieżkę obsługuje lokalnie to samo proxy. Skrypt czeka do 30 sekund na gotowość API edytora ComfyUI. Na innych stronach nie uruchamia mostu. Nie używa userscriptu, GM ani proxy cookies.

`responseInterceptor` z `http-proxy-middleware` rozpakowuje skompresowany HTML i przelicza długość odpowiedzi. Tylko wybrane odpowiedzi HTML są buforowane; pliki, filmy, API i WebSocket zachowują normalne strumieniowanie. HTML w kodowaniu innym niż UTF-8/ASCII jest pomijany. Usuwamy nieaktualne walidatory zmodyfikowanego HTML. HTML i skrypt otrzymują `Cache-Control: no-store`; nawigacje HTML nie wysyłają warunków do starego cache backendu.

Źródła to `extension/bridge.js` oraz importowany przez niego `extension/validation.js`, serwowany pod `/_comfy_mcp/validation.js`. Node czyta je bezpośrednio z `extension/` przy każdym żądaniu. Po zmianie JS odśwież kartę, bez restartu Node. Po zmianie źródeł serwera w `src/` uruchom ponownie proces HTTP. Źródła serwera oraz testy mają format JavaScript (.js); opisy JSDoc nie wymagają transformacji ani osobnych narzędzi.

CSP pozostaje bez zmian. Polityka dopuszczająca skrypty z tego samego originu pozwala na wczytanie skryptu; bardziej restrykcyjne CSP może go zablokować. Log rozróżnia `html.injected` (z informacją o obecności CSP), `inject.script_served`, `inject.skipped` oraz `inject.error`. Samo pobranie skryptu nie jest jeszcze dowodem wykonania; na tym etapie potwierdzamy je komunikatem w konsoli przeglądarki.

## Praca z grafem

Gotowy edytor otwiera jeden WebSocket `/_comfy_mcp/ws` na stronę przeglądarki. To połączenie obsługuje lokalny Node, niezależnie od przekazywanego WebSocket `/ws` backendu. Wewnętrzne zakładki są monitorowane przez subskrypcje stanu ComfyUI i zdarzenie `graphChanged`, bez obserwowania DOM. `status` zwraca `browser_connections` i `workflows_opened` z polami `id`, `workflow_uuid`, `name`, `path`, `active`, `modified`, `temporary`. `path` to natywna ścieżka zapisu w danych użytkownika (np. `workflows/projekt/scena.json`) albo `null` dla tymczasowego workflow. `workflow_uuid` pochodzi z grafu, także tymczasowego; brak dostępnego identyfikatora daje `null`. UUID może się powtarzać w kopiach dokumentu, a krótkie `id` kieruje operacje do konkretnej zakładki. Wiele okien i kart może korzystać z jednej sesji proxy.

Po komunikacie powitalnym mostu u góry strony pojawia się subtelny baner z `Real URL` backendu (bez parametrów zapytania). Adres przekazuje Node. Zielony `MCP Connect` wymaga pasującej odpowiedzi na aplikacyjny ping JS, nie tylko otwartego WebSocketu. Ping jest wysyłany co 5 sekund od ostatniej odpowiedzi, a timeout odpowiedzi i powitania wynosi 10 sekund. Brak odpowiedzi, błąd lub zamknięcie socketu zmienia baner na czerwony `MCP Disconnect`, zachowując adres. Przy działającym zegarze strony ciche zerwanie jest wykrywane najpóźniej po około 15 sekundach; uśpienie strony lub blokada jej JS może ten czas wydłużyć. Ponawianie co 1 do 15 sekund nie wymaga zdarzenia close. Spóźnione odpowiedzi poprzedniego połączenia są ignorowane. Nowe połączenie ponownie zgłasza otwarte zakładki i staje się zielone dopiero po potwierdzeniu heartbeat. Heartbeat nie zeruje timeoutu bezczynności HTTP i nie jest logowany jako aktywność. Wstrzymanie strony i usunięcie mostu czyszczą timery. Restart HTTP nadal wymaga nowego `connect`, bo nie odtwarzamy usuniętych sesji proxy. Baner używa Shadow DOM, nie przechwytuje kliknięć i nie potwierdza dostępności GPU ani możliwości wykonania grafu.

Oba narzędzia wymagają tylko `id` ze statusu, np. `workflow_download({"id":"7fa2c8d1-w3","file":"E:/graf.json"})`. ID zawiera prefiks bieżącej sesji i licznik workflow w jej moście przeglądarki: `7fa2c8d1-w1`, `7fa2c8d1-w2` itd. MCP wyszukuje sesję i stronę w istniejącym rejestrze; wewnętrzny identyfikator zakładki nie jest zwracany agentowi. Aktualizacje nazwy, aktywności i stanu zmian zachowują ID. Zamknięcie zakładki, utrata połączenia lub sesji usuwa przypisanie. Ponowne zgłoszenie dostaje nowe ID. Nowy `connect`, także po restarcie HTTP, nadaje nowy prefiks. Stare ID zwraca `WORKFLOW_NOT_FOUND`, bez trafienia do nowej zakładki i bez przechowywania wygasłych ID. W przykładach poniżej `id` zawsze oznacza pełne ID z prefiksem zwrócone przez MCP.

Narzędzia nie wybierają innej zakładki, gdy wskazana zniknie (`WORKFLOW_NOT_FOUND` wymaga ponownego sprawdzenia statusu). Operacje na jednej stronie są kolejkowane. Odczyt aktywuje wskazaną zakładkę i korzysta z `app.rootGraph.serialize()`. Podmiana aktywuje zakładkę dopiero po walidacji i korzysta z `app.loadGraphData()`. Jest to zwykły ComfyUI Workflow JSON (`nodes`, `links`, grupy, pozycje, parametry, definicje subgrafów i pozostałe metadane), a nie format wykonawczy API.

`workflow_upload` wykonuje kolejno:

1. Parsowanie lokalnego JSON i sprawdzenie podstawowej struktury. Błąd składni daje `WORKFLOW_INVALID_JSON`, bez komunikacji z edytorem.
2. Walidację przez `validateWorkflow(json)` w mostku frontendu: natywny schemat Workflow JSON, odświeżenie katalogu przez `app.reloadNodeDefs()`, spójność połączeń i dostępność typów węzłów, następnie natywne skanery brakujących modeli i referencji na osobnej instancji grafu. Sprawdzenie nie aktywuje docelowej zakładki. Osobny UUID izoluje tymczasowy graf od magazynów działającego edytora. Subgrafy korzystają z natywnych konstruktorów; fabryki potrzebne do ich konfiguracji są przywracane synchronicznie przed dalszymi odczytami.
3. Aktywację docelowej zakładki i podmianę wyłącznie po poprawnej walidacji.

Niepoprawny kandydat zwraca błąd narzędzia `WORKFLOW_VALIDATION_FAILED` z `id` i `validation`: `valid`, `validator: "frontend"`, `error_count`, `errors`. Lista zawiera maksymalnie 50 problemów z `code`, `message` i opcjonalnymi `node_id`, `field`; licznik obejmuje wszystkie wykryte problemy. Przykładowe kody to `WORKFLOW_SCHEMA`, `INVALID_LINK`, `MISSING_NODE`, `MODEL_MISSING`, `REFERENCE_MISSING`. Graf pozostaje bez podmiany. Brak obsługiwanych funkcji frontendu (`FRONTEND_VALIDATION_UNSUPPORTED`), błąd odświeżenia katalogu (`CATALOG_REFRESH_FAILED`) lub nierozstrzygnięta dostępność zasobu również blokują podmianę. Nie traktujemy nieudanego sprawdzenia jak sukcesu.

Funkcje schematu i skanerów są wyszukiwane w załadowanych modułach frontendu według nazw plików i eksportowanych funkcji, bez zaszywania hashy bundli. Zmiana tych wewnętrznych API może wymagać osobnego dostosowania integracji. To walidacja wstępna, bez CLI i uvx: wykrywa zasoby rozpoznawane przez natywne skanery, ale nie gwarantuje kompletności połączeń wymaganych do wykonania, poprawności zakresów parametrów, zgodności typów, wag ani możliwości renderowania. Walidację wykonania nadal przeprowadza backend przy `run`.

Udana podmiana zwraca `validation.valid: true`, zachowuje tożsamość zakładki i historię cofania. Edytor oznacza różnicę względem zapisanej wersji jako niezapisaną zmianę; wczytanie identycznej zapisanej zawartości może pozostawić zakładkę czystą. Przy błędzie ładowania most próbuje przywrócić poprzedni graf, jeżeli nadal jest w tej samej zakładce. Nie ma tokenu odczytu: podmiana może nadpisać poprawki użytkownika wykonane po odczycie. Jawny zapis na backendzie wykonuje `workflow_save`. Transfer plików wejściowych i wynikowych obsługują osobne `backend_upload` i `backend_download`.

`modified` i `temporary` opisują niezależne cechy. `modified` oznacza różnicę względem wczytanego lub zapisanego stanu; `temporary` oznacza workflow bez własnego zapisanego pliku na backendzie. Nowy, nietknięty workflow może więc mieć `modified: false` oraz `temporary: true`, a zmieniony zapisany projekt `modified: true` oraz `temporary: false`.

`workflow_new({"session_id":"..."})` używa istniejącego połączenia z backendem. Most wysyła wyłącznie zdarzenia `window.focus`, bez sprawdzania `document.hasFocus()` i bez badania czasu od ostatniej aktywności. Node nadaje im wewnętrzne numery i wybiera ostatnio aktywowaną nadal połączoną stronę danej sesji. Przy braku takich zdarzeń wybiera pierwszą połączoną stronę. Zniknięcie strony usuwa jej stan focusu; nie ma historii rozłączonych stron ani dodatkowych pól focusu w statusie. Brak strony zwraca `BROWSER_NOT_CONNECTED`. Polecenie tworzy pusty Workflow JSON przez natywny magazyn ComfyUI, ładuje go i aktywuje nową wewnętrzną zakładkę. Nie przełącza okna systemowego ani karty samej przeglądarki. Wynik ma `id`, `name`, `path: null`, `modified` i `temporary`.

`workflow_open({"session_id":"...","path":"workflows/projekt/scena.json"})` przyjmuje dokładne `path` z `backend_workflow_list`, z prefiksem workflows/. Najpierw sprawdza otwarte zakładki wszystkich połączonych stron tej sesji. Znalezienie zapisanej ścieżki zwraca błąd narzędzia `{"error":"WORKFLOW_ALREADY_OPEN","session_id":"...","id":"7fa2c8d1-w12"}`, bez przełączania, przeładowania ani utraty niezapisanych zmian. Agent może dalej pracować na zwróconym ID. Równoczesne próby otwarcia są kolejkowane w istniejącej kolejce sesji, aby po pierwszym otwarciu kolejne dostały jego ID zamiast tworzyć duplikaty.

Jeżeli ścieżka nie jest otwarta, `workflow_open` wybiera stronę zgodnie z tą samą regułą focusu co `workflow_new`. Most odświeża natywny rejestr zapisanych workflow, ładuje wybrany plik przez klienta API frontendu i otwiera go w edytorze. Zakładka zostaje aktywowana, a wynik zawiera `session_id`, nowe `id`, `name`, `path`, `modified`, `temporary`, bez treści grafu. Brak pliku zwraca `WORKFLOW_NOT_FOUND`. Most ponownie sprawdza otwarte zakładki wewnątrz kolejki strony; gdy w międzyczasie użytkownik otworzył ten sam graf w tej stronie, zwraca błąd z jego ID. Stan zakładek w `status` ma wyłącznie nazwę `workflows_opened`; starego `workflow_tabs` nie zwracamy jako aliasu.

`workflow_save({"id":"7fa2c8d1-w12"})` aktywuje wskazaną zakładkę, przechwytuje bieżący stan grafu i zapisuje go przez natywne metody frontendu. Workflow bez zapisu wymaga nazwy i zwraca `NAME_REQUIRED`, bez otwierania formularza. `workflow_save({"id":"7fa2c8d1-w12","name":"projekt/scena.json"})` zapisuje pod ścieżką względem workflows/; brakujące `.json` jest dodawane. Nie przekazujemy tu prefiksu workflows/ z pola `path` statusu. Podanie dotychczasowej ścieżki zapisanego workflow wykonuje zwykły zapis. Nowa nazwa zajęta w edytorze lub na backendzie zwraca `NAME_EXISTS`; zapis pod nową nazwą korzysta też z natywnego zabezpieczenia przed nadpisaniem na backendzie. Nie ma argumentu overwrite ani automatycznych formularzy. Dla tymczasowego workflow pierwszy zapis zachowuje ID zakładki. Zapis istniejącego dokumentu pod nową nazwą tworzy kopię zgodnie z mechanizmem ComfyUI, z nowym UUID grafu i nową aktywną zakładką. Zawsze używamy docelowego `id` zwróconego przez polecenie. Wynik zawiera `id`, `name`, `path`, `modified`, `temporary`, `saved: true`, bez treści grafu. Zapis nie uruchamia wykonania.

Tworzenie, otwieranie i zapis korzystają z tej samej kolejki mostu co odczyt, podmiana i run. Aktualizacja listy zakładek pochodzi z istniejących subskrypcji stanu i akcji frontendu; polecenia nie utrzymują osobnego rejestru workflow. Most publikuje aktualną listę przed potwierdzeniem operacji, dlatego zwrócone nowe `id` jest od razu dostępne w statusie. Po błędzie, timeout lub rozłączeniu sprawdzamy status przed ponowieniem: operacja mogła już utworzyć zakładkę albo zapisać plik. Błąd zapisu może pozostawić niezapisaną zakładkę docelową; nie udajemy pomyślnego zapisu ani nie cofamy automatycznie zmian użytkownika.

Wymagane `file` oznacza bezwzględną lokalną ścieżkę. Odczyt z eksportem zapisuje plik i zwraca tylko ID, stan oraz liczbę klocków i połączeń. Domyślnie nie nadpisuje istniejącego pliku (`overwrite: true` zezwala na nadpisanie). Podmiana z pliku zwraca podsumowanie zamiast całego grafu. Oba narzędzia obsługują wyłącznie lokalne pliki; argument z grafem JSON i odczyt bez pliku nie są obsługiwane. Brak strony, zamknięta zakładka, zajęty edytor i rozłączenie kończą się błędem. Timeout nie potwierdza wyniku podmiany: trzeba ponownie odczytać stan, zamiast automatycznie ponawiać operację.

`run({"id":"7fa2c8d1-w1"})` używa tego samego mostu i kolejki poleceń na stronie. Aktywuje wskazany workflow, buduje format wykonawczy przez `app.graphToPrompt()` i wywołuje klienta API edytora `api.queuePrompt(0, prompt)` dokładnie raz. Wykorzystuje bieżące parametry grafu, bez automatycznej kolejki i bez batchowania. Nie zapisuje workflow. Przed wysłaniem ponownie sprawdza, czy wskazana zakładka nadal jest aktywna.

Potwierdzenie ma postać `{"id":"7fa2c8d1-w1","accepted":true,"prompt_id":"..."}`. `accepted` oznacza przyjęcie zlecenia przez backend, nie zakończenie renderowania. Odrzucenie ma `accepted: false`, `http_status`, zwięzły `error` i `node_errors` (typ, komunikat i szczegóły, bez pełnych konfiguracji wejść i tracebacku); MCP oznacza tę odpowiedź jako błąd narzędzia. Błąd budowania promptu następuje przed wysłaniem i również daje `accepted: false`. Utrata odpowiedzi po wysłaniu daje `RUN_OUTCOME_UNKNOWN`; timeout i rozłączenie także nie potwierdzają wyniku. Nie ponawiamy automatycznie. Aktualny stan, błąd wykonania i pliki wynikowe odczytuje się przez `backend_status`, porównując `prompt_id`.

## Stan backendu

`backend_node_info` poznaje możliwości aktualnego backendu przez autoryzowane proxy sesji, bez CLI i bez otwartej strony. Nazwa typu to `node.type` w Workflow JSON (lub `class_type` w formacie wykonawczym API), nie ID instancji węzła.

```js
backend_node_info({session_id: "...", query: "checkpoint", limit: 5})
backend_node_info({session_id: "...", node_type: "CheckpointLoaderSimple"})
backend_node_info({session_id: "...", node_type: "KSampler"})
```

Bez `node_type` pierwszy odczyt pobiera `/object_info` do Node. Wyszukujemy wszystkie słowa `query` bez rozróżniania wielkości liter w nazwie typu, nazwie ekranowej, kategorii, opisie i aliasach. Nie zwracamy agentowi całego katalogu ani list wyboru. Wynik zawiera `session_id`, `query`, `total`, `offset`, `next_offset` oraz `nodes`: zwięzłe wpisy `node_type`, `display_name`, `category`, `description` (do 300 znaków). Wyniki sortujemy po nazwie typu. Domyślnie zwracamy 30 pozycji, `limit` dopuszcza od 1 do 100. Kolejną stronę wskazuje `next_offset`; `null` oznacza koniec. Brak query pozwala przeglądać katalog stronami. Różne query i kolejne strony korzystają z tej samej odpowiedzi w pamięci sesji, bez kolejnych requestów i bez plików cache na dysku.

Z `node_type` pierwszy odczyt wykonuje GET `/object_info/{typ}` z zakodowaną nazwą; dalsze odczyty tego URL korzystają z cache. Wynik zawiera `session_id`, `node_type` i pełną natywną `definition`, także dodatkowe pola backendu. Zachowujemy `input`, `input_order`, wyjścia, ustawienia parametrów i kompletne listy wyboru. Dostępne modele znajdują się w odpowiednich wejściach, np. `definition.input.required.ckpt_name[0]`. Są to wartości udostępnione przez dany węzeł, nie niezależny wykaz wszystkich modeli ani gwarancja zgodności modelu z grafem. Definicja opisuje typ węzła, a nie bieżące wartości konkretnej instancji w workflow. W tym trybie nie podajemy `query` ani paginacji. Nieznany typ zwraca błąd `NODE_TYPE_NOT_FOUND`, a błędna odpowiedź backendu `BACKEND_INVALID_NODE_INFO`. Nie instalujemy węzłów ani modeli i nie uruchamiamy generowania.

Oba endpointy korzystają z grupy `nodes` w osobnym `PromiseCache` danej sesji proxy. Kluczem jest pełny URL. `cachePromise({group, key}, action)` przyjmuje funkcję zwracającą promesę i zwraca zwykłą `Promise<T>`, współdzieląc również trwające wywołania tego samego klucza. Biblioteka p-memoize przechowuje wyłącznie pomyślnie sparsowany i zwalidowany wynik, bez TTL. `clear(group, key)` usuwa jeden wpis, `clear(group)` grupę, a `clear()` wszystko. Czyszczenie uniemożliwia ponowne zapisanie wyniku starszego wywołania, które jeszcze trwało. Błędy, w tym brak typu węzła, nie pozostają w cache. Odpowiedź 200 na upload obrazu lub maski przez proxy (także z UI, z opcjonalnym prefiksem /api) unieważnia grupę nodes; nieudany upload jej nie usuwa. Zmiana Authorization czyści cache sesji. Disconnect, zastąpienie sesji i zamknięcie HTTP również go usuwają. Restart samego ComfyUI, zmiana plików poza proxy lub instalacja rozszerzeń nie zerują pamięci Node; nowy connect tworzy świeży cache. Walidacja w przeglądarce nadal odświeża własny katalog bez cache Node.

`retryPromise(options, action)` jest osobną warstwą opartą o p-retry. Tylko odczyty object_info mogą być ponowione do dwóch razy (łącznie do trzech prób), z opóźnieniami 250 i 500 ms. Ponawiamy błędy sieci oraz HTTP 408, 429, 500, 502, 503, 504. Anulowanie, błędy autoryzacji, brak endpointu lub typu, niepoprawny JSON i błędy schematu nie są ponawiane. Walidacja odbywa się po odczycie, przed zapisem w cache. Mechanizm nie obejmuje run, uploadu, zapisu workflow, statusów ani strumieni pobieranych plików.

`backend_workflow_list({"session_id":"..."})` wykonuje jeden GET `/userdata?dir=workflows&recurse=true&full_info=true` przez proxy z zapamiętaną autoryzacją sesji. Nie wymaga połączonej strony. Wynik ma `session_id` oraz `workflows`: listę plików z `path`, `size`, `modified` i opcjonalnym `created`. Ścieżki uzupełniamy o workflows/, aby zgadzały się z `status.workflows_opened` i nadawały bezpośrednio do `workflow_open`. Rozmiary są w bajtach, daty to Unix w milisekundach z backendu. Zwracamy tylko pliki `.json`, bez pobierania ich zawartości ani dodatkowych requestów o metadane. Katalogi wynikają ze ścieżek plików; nie listujemy pustych katalogów. Brak endpointu, błąd autoryzacji i nieprawidłowa odpowiedź są jawnymi błędami, a nie pustą listą. Lista dotyczy zapisanych plików; niezapisane zakładki pokazuje `status.workflows_opened`.

`backend_inputs_list({"session_id":"..."})` wykonuje jeden GET `/internal/files/input` przez proxy z autoryzacją sesji. Zwraca `session_id`, `proxy_url`, `root_only` i `files`: oryginalne ciągi backendu w oryginalnej kolejności, np. `["example.png [input]"]`. `root_only` wynosi `false`, jeżeli choć jedna zwrócona ścieżka zawiera `/` lub `\`; w przeciwnym razie, także dla pustej listy, wynosi `true`. Opisuje zawartość odpowiedzi, nie gwarantuje kompletności listy. Dzięki temu podfoldery zwrócone przez przyszłą wersję backendu będą widoczne bez zmian w MCP. Nie dodaje dat, rozmiarów ani typów na podstawie rozszerzeń. Nie sprawdza plików osobnymi requestami, nie przeszukuje podfolderów ani zapisanych grafów i nie wymaga otwartej strony. Błąd HTTP lub nieprawidłowa odpowiedź są błędem narzędzia. Do pobrania służy `backend_download`: przekazujemy ścieżkę bez końcowego ` [input]`. MCP sam rozdziela podfolder i nazwę oraz koduje parametry requestu.

`backend_status({})` sprawdza zadania wszystkich bieżących sesji proxy; `backend_status({"session_id":"..."})` tylko wskazaną sesję. Rejestr powstaje przez przechwycenie udanej odpowiedzi POST `/prompt` lub `/api/prompt`. Obejmuje `run` MCP i kliknięcia Run na stronie otwartej przez nasze proxy. Odrzucone prompty nie trafiają do rejestru. Nie przechowujemy grafów ani treści requestów. Nowe połączenie nie dziedziczy rejestru poprzedniej sesji. Run wykonany bezpośrednio pod adresem backendu widać wyłącznie przez `backend_history`.

Status wykonuje GET `/api/jobs/{prompt_id}` tylko dla znanych zadań, w partiach do ośmiu równoległych odczytów. Jedna odpowiedź zawiera stan i wszystkie metadane wyników. Zakończone zadania przechowujemy w pamięci do upływu 12 godzin od zakończenia, bez ponownego pobierania przy kolejnych wywołaniach. Aktywne zadania mogą być starsze. Przyjęte zadanie, którego backend już nie znajduje, trafia do `unavailable` z `prompt_id` i błędem HTTP; takie ID oraz zakończone zadania bez czasu zakończenia usuwamy po 12 godzinach od ich przyjęcia. Wygasłe wpisy są usuwane przy odczycie statusu; całość znika razem z sesją.

`backend_history` ma te same argumenty, ale odpytuje pełny backend. Wykonuje dwa odczyty `/api/jobs` oraz dodatkowy `/api/jobs/{prompt_id}` dla zakończonych zadań z wynikami, aby zebrać wszystkie pliki. Pokazuje również zadania spoza MCP i poprzednich sesji. Nie korzysta z cache sesyjnego.

Oba polecenia zwracają tablicę `backends`, z adresem, ID sesji, `ok` i danymi lub błędem. Nie wymagają otwartej strony ani nie aktywują zakładek. Requesty przechodzą przez proxy z cookies i Authorization. Błąd jednego backendu nie ukrywa pozostałych. Błędy HTTP i nieprawidłowe odpowiedzi są jawne. Status bez zarejestrowanych zadań zwraca puste listy bez requestów, nie jest testem osiągalności backendu.

`active` zawiera wszystkie zadania `pending` i `in_progress`, niezależnie od wieku. `recent` zawiera `completed`, `failed` i `cancelled` z ostatnich 12 godzin. Okno liczymy wyłącznie od czasu zakończenia operacji. Zadania bez czasu zakończenia nie trafiają do `recent`; ich liczbę pokazuje `undated_history_count`. Korzystamy z historii zachowanej przez backend, bez własnego archiwum i bez przypisywania wyniku do ostatniego uruchomienia workflow.

Każde zadanie zawiera `prompt_id` (backendowe ID zadania), `workflow_uuid` (backendowe ID grafu lub `null`), natywny `status`, `priority`, `create_time`, `execution_start_time`, `execution_end_time`, `elapsed_seconds` i zwięzły `error`. Czasy backendu są znacznikami Unix w milisekundach. Czas trwania podajemy tylko, jeżeli backend udostępni moment rozpoczęcia; w przeciwnym razie zwracamy `null`. W `recent` pole `outputs` zawiera `filename`, `subfolder`, `type` i złożone `path`, bez URL-i. `path` i `type` można przekazać bezpośrednio do `backend_download` z `session_id` danego backendu. W historii błąd dodatkowego odczytu wyników jest podany w `outputs_error`. Pomijamy pełne grafy, zawartość plików, podglądy osadzone, tracebacki i wejścia węzłów. Agent może porównać `workflow_uuid` z listą w `status`.

## Transfer plików

```js
backend_upload({session_id: "...", file: "E:/referencja.png", name: "referencja.png"})
// {session_id: "...", file: "E:/referencja.png", path: "referencja.png", type: "input", bytes: 12345}

backend_download({session_id: "...", path: "referencja.png", file: "E:/pobrana.png"})
backend_download({session_id: "...", path: "projekt/render.mp4", type: "output", file: "E:/render.mp4"})
```

Upload wymaga bezwzględnej lokalnej ścieżki `file`. `name` jest opcjonalną nazwą docelową, domyślnie nazwą lokalnego pliku, bez separatorów katalogów. Wysyłamy wyłącznie do głównego input/: multipart do `/upload/image` z `type=input`, bez pól subfolder, overwrite i własnych hashy. Argument `subfolder` jest odrzucany. Backend rozstrzyga kolizje; MCP zwraca faktyczną nazwę z odpowiedzi, nie zgaduje jej. Ponowny upload identycznych bajtów pod tą samą nazwą może wskazać istniejący plik, a zmienionej zawartości plik z dopiskiem `(1)` itd. Upload nie zmienia grafu: zwrócone `path` agent wpisuje do odpowiedniego węzła. Katalog jest odświeżany przed walidacją `workflow_upload`, bez rozsyłania odświeżenia do wszystkich okien po uploadzie. Nie ma automatycznych ponowień po błędzie. `backend_download` nadal pozwala pobierać pliki z istniejących podfolderów.

Download wymaga `session_id`, zdalnego `path` i bezwzględnego lokalnego `file`. `type` domyślnie wynosi input, dopuszcza też output i temp. MCP samo buduje `/view` z poprawnie zakodowanymi parametrami; agent nie musi znać URL ani portu proxy. Bajty są przesyłane strumieniowo do pliku tymczasowego obok celu, następnie kopiowane bez prawa nadpisania istniejącego celu. Nie ma argumentu overwrite. Nieudane pobranie usuwa plik tymczasowy; istniejący lokalny plik pozostaje bez zmian. Rodzic katalogu docelowego musi istnieć. Wynik zawiera wyłącznie `session_id`, lokalne `file`, zdalne `path`, `type` i `bytes`. Transfery korzystają z sesji bez otwartej strony, nie aktywują workflow i nie zwracają zawartości pliku ani URL-i.

## Kod

- `src/index.js`: uruchomienie i zamknięcie procesu.
- `src/mcp.js`: wykonanie narzędzi oraz transport HTTP.
- `src/tools.js`: jedyne definicje i rejestracja narzędzi, wspólne dla HTTP i CLI.
- `src/cli.js`: manifest, walidacja argumentów i przekazywanie zlecenia do HTTP.
- `src/stdio.js`: wejście transportu stdio, z lokalnym lub publikowanym CLI.
- `src/adapter.js`: transparentne delegowanie tools/list i tools/call do CLI.
- `src/cli-runner.js`: wykonanie lokalnego CLI albo npx @latest i odbiór JSON.
- `src/daemon.js`: start w tle na żądanie i połączenie z procesem HTTP.
- `src/settings.js`: wspólna identyfikacja serwera i port.
- `src/sessions.js`: sprawdzenie adresu i cykl życia sesji.
- `src/proxy.js`: reverse proxy, WebSocket i magazyn cookies.
- `src/inject.js`: dodawanie znacznika do HTML i serwowanie skryptu.
- `src/browser.js`: połączenia stron, lista zakładek i kierowanie poleceń.
- `src/workflow.js`: format grafu oraz lokalne pliki wejścia/wyjścia.
- `src/log.js`: zwięzły log diagnostyczny sesji.
- `src/ports.js`: zapamiętywanie pierwszego portu proxy dla backendu.
- `src/backend.js`: odczyt metadanych kolejki, historii z 12 godzin, listy inputów i zapisanych workflow.
- `src/nodes.js`: wyszukiwanie typów węzłów i natywne definicje przez object_info.
- `src/cache-promise.js`: bezterminowy cache wyników promes, klucze i grupy w pamięci sesji.
- `src/retry-promise.js`: niezależny wrapper ponawiania funkcji asynchronicznych.
- `src/files.js`: upload i strumieniowy download plików przez proxy sesji.
- `extension/bridge.js`: operacje edytora i komunikacja WebSocket.
- `extension/validation.js`: walidacja kandydata przez natywne funkcje frontendu, przed podmianą.

Logi powstają w katalogu tymczasowym systemu: na Windows `%TEMP%\comfyui-mcp\<session_id>.jsonl`. `status` czeka na zapis oczekujących wpisów i zwraca ścieżkę w `reverse_proxy_log_path`, bez wczytywania treści do kontekstu agenta. `connect` wywołuje wewnętrznie tę samą metodę `status(id)`, dlatego zwraca identyczny zestaw pól. Pliki pozostają po rozłączeniu i restarcie i można je dalej czytać po wcześniej zwróconej ścieżce. Nie przechowujemy historii sesji w pamięci. Są materiałem tymczasowym i można je usuwać po zakończeniu diagnostyki.

Log zawiera cykl życia sesji, otwarcie przeglądarki, zmianę Authorization (bez wartości), rozpoczęcie i wynik POST/PUT/PATCH/DELETE oraz innych żądań zmieniających dane, nawigacje HTML, przekierowania, odpowiedzi ustawiające cookies, błędy HTTP i proxy, przerwane odpowiedzi oraz połączenie/otwarcie/odrzucenie/zamknięcie WebSocket. Dla żądań podaje identyfikator, metodę, ścieżkę, status, czas trwania i obecność cookies, Authorization oraz standardowego nagłówka CSRF. Parametry URL mają zapisane tylko nazwy. Pomijane są treści requestów, wartości cookies, poświadczenia, tokeny, zwykłe udane GET/HEAD i wiadomości WebSocket.

To diagnostyka ruchu widocznego dla proxy. Błędy JavaScript i stan injectingu w stronie wymagają późniejszego mostu z frontem; obecna wersja nie obserwuje ich bezpośrednio.

Kontrole: `npm test`. Testy JavaScript również uruchamia natywnie Node.

`test/fixtures/backend-key.pem` i `backend-cert.pem` są publicznymi danymi testowymi, wyłącznie do lokalnego testu niezaufanego HTTPS/WSS i Basic Auth.
