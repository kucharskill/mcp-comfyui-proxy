# Most MCP i ComfyUI w przeglądarce

## Zakres

Jeden proces Node nasłuchuje na `127.0.0.1:37861`: `/mcp` udostępnia Streamable HTTP agentom, `/ws` obsługuje userscripty, a `/extension/comfy.user.js` i `/extension/comfy.meta.js` dystrybuują kod oraz metadane. Zainstalowany w Tampermonkey jest wyłącznie stały `extension/comfy-loader.user.js`. Nie zapisuje kopii pobieranego kodu.

Kod mostu korzysta z publicznego punktu wejścia `window.comfyAPI.app.app` i udostępnionego magazynu `app.extensionManager.workflow`. Nie analizuje elementów DOM zakładek. Subskrypcje Pinia `$subscribe`, `$onAction` oraz zdarzenie `graphChanged` powodują ponowne uzgodnienie listy; identyczne listy nie są wysyłane ponownie. Obserwator nie wywołuje akcji magazynu podczas budowania listy, co zapobiega rekursji.

Nie jest to automatyzacja dowolnego JS. Przeglądarka przyjmuje wyłącznie cztery nazwane metody: `read`, `replace`, `save`, `context`.

## Protokół WebSocket, wersja 1

1. Userscript wysyła `hello` z `protocol: 1` i lokalnym tokenem mostu. Node odpowiada `welcome`.
2. Userscript wysyła `tabs` z pełną aktualną listą zakładek. Zniknięcie ID oznacza zamknięcie. Lista zawiera ID, nazwę, stan modified/temporary/active, adres strony, backendu i bazę API oraz wykryte wersje.
3. Node wysyła `request` z `request_id`, `workflow_tab_id`, `method` i `args`.
4. Userscript wykonuje żądania kolejno i odsyła `result` z tym samym `request_id`, `ok` oraz wynikiem albo błędem `code/message`.

ID zakładek są losowe i nie pochodzą z nazwy pliku ani `workflow.id` w JSON. Serwer wiąże każde ID z jednym połączeniem i nie przyjmuje odpowiedzi z innego socketu. Zamknięcie połączenia usuwa jego cele i odrzuca oczekujące żądania. Żądanie ma timeout 30 sekund; serwer sprawdza żywotność socketów co 15 sekund.

Reconnect zachowuje ID nadal otwartych zakładek i wysyła pełną listę ponownie. Restart Node nie wymaga przeładowania strony. Przeładowanie strony lub ponowne wykonanie całego skryptu tworzy nowe ID i unieważnia stare tokeny.

Adres API pochodzi z `api.apiURL('/')`, z zachowaniem prefiksu ścieżki. Nie jest konstruowany przez zgadywanie portu 8188. Adres strony w ewidencji nie zawiera query/hash, aby nie przenosić ewentualnych tokenów URL do odpowiedzi agentowi.

## Graf i ochrona zmian

`read` aktywuje wybraną zakładkę, kończy przechwycenie stanu trackera i używa `app.rootGraph.serialize()`. Zwraca zwykły Workflow JSON. Przy eksporcie do pliku MCP zwraca tylko ścieżkę, liczbę klocków/połączeń, hash i token.

Token jest nieprzezroczystym kluczem do kopii kanonicznie zapisanego stanu i wewnętrznej nazwy workflow. Nie modyfikuje samego grafu. Userscript przechowuje do 100 ostatnich snapshotów w pamięci. Zmiana treści/nazwy, zamknięcie lub przeładowanie uniemożliwia użycie nieaktualnego tokenu. Powrót do identycznej treści w tej samej zakładce nie stanowi konfliktu danych.

`replace` sprawdza podstawową strukturę, unikalność ID, istnienie końców połączeń i dostępność typów klocków w aktualnym frontendzie, następnie korzysta z `app.loadGraphData`. Przy podmianie przywraca poprzedni punkt odniesienia zapisanych zmian, dodaje poprzedni graf do undo i oblicza modified. Nie zapisuje pliku na backendzie ani nie generuje. Wykorzystuje `skipAssetScans: true`; rozszerzenia frontendu nadal mogą uruchamiać swoje hooki ładowania.

Jeśli natywne ładowanie zawiedzie, most odtwarza poprzedni graf i historię. Nie wykonuje odtwarzania w innej zakładce, jeśli użytkownik zdążył przełączyć cel. Niepowodzenie odtworzenia jest osobnym błędem `ROLLBACK_FAILED`, bez kolejnych prób.

`save` wymaga bieżącego tokenu i zapisanej nazwy pliku. Wywołuje natywny zapis ComfyUI. Dla nienazwanego workflow zwraca `UNSAVED_WORKFLOW`, zamiast otwierać dialog lub zgadywać nazwę. Funkcja Save As nie jest częścią tej wersji. Historia po stronie backendu nie jest sprawdzana pod kątem równoległych zmian z SSH; zapis ma semantykę natywnego zapisu ComfyUI.

Typowe błędy: `TAB_UNAVAILABLE`, `TAB_CLOSED`, `DISCONNECTED`, `STALE_STATE`, `EDITOR_BUSY`, `TARGET_CHANGED`, `MISSING_NODE`, `INVALID_WORKFLOW`, `UNSAVED_WORKFLOW`, `TIMEOUT`. Nie ma automatycznego wybierania innej karty, rozwiązywania konfliktów ani generowania kodu naprawczego.

## Assety

MCP pobiera kontekst wybranej zakładki i wykonuje zwykłe żądania HTTP do jej backendu. Przekazuje identyfikator `Comfy-User`, jeśli frontend go używa. Cookies, Cloud Auth i mechanizm autoryzacji przez przeglądarkę pozostają poza zakresem. Błędy 401/403 są zwracane agentowi.

- Lista: Assets API, jeśli `features.assets` jest włączone. W przeciwnym razie wejścia z katalogów LoadImage/LoadAudio/LoadVideo, wyjścia z historii wykonań. Fallback jest jawnie niepełny i nie oznacza listingu dysku.
- Upload: multipart `POST upload/image`, pola `image`, `type`, `subfolder`, `overwrite`. Endpoint mimo nazwy przyjmuje także audio i wideo. Respektowany jest limit `max_upload_size`.
- Download: `GET view` z nazwą, podfolderem i typem. Dane są strumieniowane do pliku tymczasowego, a plik docelowy zatwierdzany po sukcesie. Nadpisanie wymaga jawnego argumentu.

Nie ma arbitralnego URL pobierania, dostępu SSH, zarządzania wagami ani uruchamiania renderu.

## Lokalny dostęp

Serwer nasłuchuje tylko na loopback. MCP HTTP stosuje walidację Host/Origin SDK. WebSocket wymaga lokalnego tokenu; generowany jest w `.bridge-token` w katalogu projektu i nie jest wersjonowany. Token nie trafia do wyników narzędzi. Dystrybuowany kod zawiera go wewnątrz swojej funkcji. Odpowiedź z kodem ma `Cross-Origin-Resource-Policy: same-origin`, aby zwykła obca strona nie mogła załadować go jako skryptu; loader pobiera kod uprzywilejowanym GM requestem. Pliku `.bridge-token` nie należy udostępniać ani usuwać przy zwykłym restarcie.

## Weryfikacja 2026-11-11

Środowisko: ComfyUI backend 0.44.0, frontend 1.57.6, backend zdalny przez istniejący tunel. Nie uruchamiano generacji na GPU.

| Przypadek rzeczywistego frontendu | Wynik |
|---|---|
| Odczyt aktywnej i nieaktywnej zakładki | Poprawna aktywacja i pełny Workflow JSON |
| Podmiana bez zapisu | Widoczna w edytorze, modified=true, plik backendu niezmieniony |
| Osobny zapis | Pełny JSON zapisany przez natywny mechanizm, modified=false |
| Dwie karty z tym samym plikiem/graph ID | Różne workflow_tab_id, zmiana trafia tylko do wskazanej karty |
| Równoległe podmiany na jednym tokenie | Jedna zmiana przyjęta, druga odrzucona jako STALE_STATE |
| Zmiana użytkownika po odczycie | Zachowana, stary token odrzucony |
| Undo/redo po podmianie | Przywraca poprzednią/nową zawartość |
| Brak typu klocka | Błąd przed podmianą |
| Symulowana awaria po częściowym wyczyszczeniu grafu | Poprzedni graf i dirty state odtworzone |
| Otwarcie, zmiana nazwy, zamknięcie zakładki | Lista aktualizowana zdarzeniami, zamknięte ID odrzucane |
| Restart Node | Obie karty łączą się ponownie bez reloadu i zachowują ID |
| Reload przez stały loader | Pobranie kodu na nowo, nowe ID, stare ID odrzucane |
| Odczyt/podmiana już wczytanego grafu | W pomiarze brak requestów backendu |
| Upload/download MP4 | Identyczne bajty, obsługa HTTP Range potwierdzona wcześniej |

Realny loader w Tampermonkey potwierdzono przed dodaniem obsługi zakładek. Podczas pierwszego testu mostu wystąpiła rekursja obserwatora i zawieszenie karty; przyczynę usunięto, dodano test regresyjny. Pełne testy grafów wykonano następnie w izolowanym Edge przez Playwright. Test reloadu używał tego samego kodu loadera z emulacją GM requestu, nie panelu Tampermonkey. Nie potwierdzono ponownie całego mostu w istniejącym profilu Thorium po tej zmianie.

Materiały robocze i wyniki testów są w `tmp/browser-recon/`, m.in. `bridge-live-basic.json`, `two-page-test.json`, `race-results.json`, `user-edit-rejected.json`, `rollback-test.json`, `reconnect-test.json` i `reload-test.json`. Kopia niezapisanej pracy sprzed testu znajduje się w `before-bridge-backup.json`. Katalog tmp jest celowo ignorowany w Git.

Ograniczenia tej wersji: brak Save As, brak przekazywania cookies/autoryzacji, niepełna lista assetów przy wyłączonym Assets API, zgodność potwierdzona tylko dla podanych wersji, natywne hooki rozszerzeń mogą wykonywać własne operacje. Własne wersjonowanie grafów i skille nie należą do tego etapu.

## Test proxy GM, 2026-11-12

W rzeczywistym profilu Thorium z userscriptem 1.1.0 potwierdzono działanie kanału dynamiczny JS -> postMessage -> userscript -> GM_proxy. Dynamiczny JS udostępnia diagnostyczne `window.__comfyMcpBridge.probeCookies()`, które zwraca wyłącznie nazwy, flagi HttpOnly/Secure i informację o obecności wartości, bez samych wartości. Opcja `{https: true}` odpytuje cookies dla tego samego hosta z protokołem HTTPS, bez wykonywania requestu HTTPS.

| Przypadek | Wynik w sprawdzonej instalacji |
|---|---|
| Dostępność GM_cookie i GM_xmlhttpRequest | Tak |
| Odczyt zwykłego cookie przez JS/proxy | Tak |
| Testowe cookie Secure bez HttpOnly, filtrowanie po URL HTTPS | Tak, potwierdzono obecność wartości |
| Testowe cookie HttpOnly, jego istnienie potwierdzone przez Playwright | Nie zostało zwrócone przez GM_cookie.list |
| Widoczność testowego HttpOnly w document.cookie | Nie |

Oba cookies testowe miały losowe nazwy i znaną niesesyjną wartość; po teście zostały usunięte. Nie zmieniano ustawień Tampermonkey ani rzeczywistych cookies autoryzacyjnych. Wynik nie rozstrzyga, czy ograniczenie HttpOnly wynika z wersji czy konfiguracji rozszerzenia. Most działa, ale odczyt HttpOnly w aktualnej konfiguracji nie został uzyskany. Nie wdrożono automatycznego przekazywania cookies do Node.
