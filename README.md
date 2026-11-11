# ComfyUI MCP

Lokalny serwer MCP w Node.js. Łączy agentów z zakładkami workflow w przeglądarce przez userscript i WebSocket. Udostępnia też wcześniejsze operacje plikowe `comfy-cli` i biblioteki wiedzy. Nie uruchamia generowania. Przeglądarkowy most nie wymaga instalacji wtyczki backendu ani SSH.

## Uruchomienie

```powershell
npm install
npm start
```

Serwer uruchamia się osobno. Klient MCP łączy się z `http://127.0.0.1:37861/mcp` przez standardowy transport Streamable HTTP. Stdio nie jest obsługiwane. Wiele klientów może korzystać z tego samego procesu. Katalog roboczy jest wykrywany na podstawie lokalizacji skryptu. Narzędzia, opisy i argumenty pochodzą z rejestracji MCP, bez osobnego helpa.

Port można zmienić zmienną środowiskową `COMFY_MCP_PORT`. Serwer nasłuchuje tylko na `127.0.0.1`. Zajęty port powoduje błąd startu, bez samoczynnego wybierania innego portu. Endpoint MCP stosuje walidację Host i Origin z oficjalnego adaptera SDK.

## Userscript

Wklej do Tampermonkey wyłącznie `extension/comfy-loader.user.js`. Ten stały loader rozpoznaje ComfyUI, pobiera kod z `http://127.0.0.1:37861/extension/comfy.user.js` przez `GM_xmlhttpRequest` i wykonuje go przez konstruktor `Function` okna strony (`unsafeWindow`). Parametr czasu i nagłówki odpowiedzi wyłączają cache. Loader nie zapisuje kodu w magazynie Tampermonkey; błędy raportuje w konsoli i nie uruchamia starszej kopii. Zgodność wykonania z ustawieniami Tampermonkey oraz CSP danej strony wymaga sprawdzenia po pierwszej instalacji.

Edytowany kod integracji to `extension/comfy.user.js`; nie instaluj go jako drugiego userscriptu. Rozpoznaje ComfyUI, czeka na gotowość aplikacji i otwiera jedno połączenie WebSocket na kartę przeglądarki. Obserwuje magazyn `app.extensionManager.workflow`, zgłasza zakładki i obsługuje odczyt, podmianę oraz osobny zapis. Zwykłe strony pomija przez `return false`.

Ten sam serwer udostępnia pełny skrypt pod `/extension/comfy.user.js` i sam nagłówek pod `/extension/comfy.meta.js`. Przy każdym żądaniu czyta plik z dysku i podstawia `@version` z czasu jego modyfikacji w UTC, z dokładnością do milisekund. Obie odpowiedzi wskazują tę samą wersję i mają `Cache-Control: no-store`. Adresy aktualizacji są generowane dla uruchomionego portu. Plik źródłowy nie jest przepisywany przez serwer.

Po edycji pliku integracji wystarczy odświeżyć stronę ComfyUI przez Playwright, po zabezpieczeniu niezapisanej pracy. Loader pobiera aktualny kod bez udziału mechanizmu aktualizacji Tampermonkey. Przy zmianie portu trzeba zmienić adres w loaderze. Ponowne wykonanie kodu integracji sprząta poprzedni obserwator i połączenie.

## Praca z przeglądarką

### Proxy GM w userscripcie

Userscript 1.1.0 deklaruje `GM_cookie` i udostępnia wewnętrzny obiekt `GM_proxy` z polami `cookie` i `xmlHttpRequest`. Dynamiczny JS otrzymuje funkcję `gmEval(code, timeout = 15000)` jako argument funkcji wykonującej pobrany kod. Nie trzeba wystawiać obiektu GM w DOM ani zmieniać dynamicznego JS, aby utrzymać ten zakres leksykalny.

`gmEval` wysyła string kodu przez `window.postMessage`; userscript wykonuje go jako asynchroniczną funkcję z argumentem `GM_proxy` i odsyła sklonowany wynik lub błąd. Żądania mają własne ID i timeout. Kod jest dowolny, bez katalogu komend. Funkcje GM z callbackami trzeba opakować w Promise w przesyłanym kodzie. Gdy `GM_cookie` jest niedostępne w danej instalacji, `GM_proxy.cookie` ma wartość `null`. Sama deklaracja uprawnienia nie gwarantuje dostępu do HttpOnly.

Ten kanał nie przekazuje automatycznie cookies do Node i nie zmienia autoryzacji dotychczasowych operacji assetów. Zainstalowany userscript należy jednorazowo zastąpić wersją 1.1.0; dynamiczny JS nadal pobiera się bez cache.

### Narzędzia

| Narzędzie | Działanie |
|---|---|
| `workflow_tabs` | Lista zgłoszonych zakładek, ich ID, nazw, stanu i adresów backendów |
| `workflow_read` | Aktywuje dokładnie wskazaną zakładkę i zwraca Workflow JSON oraz token stanu; opcjonalnie zapisuje JSON do lokalnego `file` i zwraca tylko podsumowanie |
| `workflow_replace` | Wczytuje JSON lub lokalny `file` do wskazanej zakładki; wymaga `expected_token`, zachowuje undo i nie zapisuje na backendzie |
| `workflow_save` | Osobny zapis aktywowanego workflow pod jego istniejącą nazwą; wymaga tokenu, nie otwiera dialogu |
| `asset_list` | Lista mediów z backendu wykrytego przez userscript; jawnie oznacza niepełną listę, gdy Assets API jest wyłączone |
| `asset_upload` | Wysyła lokalny obraz, audio lub film na backend tej zakładki przez HTTP |
| `asset_download` | Pobiera wskazany zasób do lokalnego pliku, strumieniowo i z zapisem przez plik tymczasowy |

Agent wskazuje wyłącznie `workflow_tab_id`; serwer wewnętrznie kieruje polecenie do odpowiedniej karty przeglądarki. Każdy odczyt/podmiana/zapis najpierw aktywuje właściwą zakładkę wewnątrz ComfyUI. Nie przełącza fokusu systemowego okna. Kilka kart z tym samym plikiem i identyfikatorem grafu otrzymuje różne ID.

Zalecany cykl: `workflow_tabs` -> `workflow_read` z lokalnym `file` -> edycja standardowego Workflow JSON -> `workflow_replace` z tokenem z odczytu -> opcjonalnie `workflow_save` z nowym tokenem z podmiany. To pełny format udostępniany przez użytkowników ComfyUI, a nie wykonawczy API JSON. Parametr `overwrite` przy lokalnym eksporcie/pobraniu jest domyślnie wyłączony.

Odczyt i podmiana już załadowanego grafu działają w pamięci frontendu bez requestu odczytu/zapisu workflow na backendzie. Pierwsza aktywacja leniwie odtwarzanej zakładki może wymagać zwykłego natywnego wczytania przez ComfyUI. Zapis i operacje na assetach korzystają z HTTP. Polecenia nie kolejkują generacji.

Token chroni przed zmianą grafu lub nazwy po odczycie. Przy `STALE_STATE` trzeba ponownie odczytać stan i świadomie przygotować nową zmianę. Zamknięte ID nie jest zastępowane innym celem. Kolejka w userscripcie porządkuje operacje z wielu agentów. Błąd/timeout zapisu wymaga odczytu stanu przed próbą ponowienia, bo wynik może być nieznany.

Szczegóły protokołu, testy i ograniczenia: [docs/browser-bridge.md](docs/browser-bridge.md).

## Pierwsze użycie

1. `status` wykrywa `uvx` standardową biblioteką `which` oraz pokazuje daty ostatniej aktualizacji wiedzy i odświeżenia CLI.
2. Jawnie wywołane `update` pobiera biblioteki przez Git i aktualizuje lokalne zależności npm. Wynik zapisuje do `log.json`. Nie instaluje ComfyUI ani modeli. Nie uruchamia skryptów instalacyjnych z repozytoriów wiedzy.
3. `install_skill` z `agent: codex` albo `claude` kopiuje nasz skill do właściwego katalogu użytkownika. Nie rejestruje samego serwera MCP. Inny istniejący skill nie jest nadpisywany.

`uvx` i `node` muszą być dostępne dla procesu; `git` i `npm` są potrzebne przy ręcznym `update`. MCP nie wykrywa ani nie używa trwałej instalacji `comfy`. Przy pierwszym użyciu CLI każdego lokalnego dnia wykonuje `uvx --from comfy-cli@latest comfy --version` i zapisuje wynik w `log.json`. Po udanym odświeżeniu polecenia wykonuje przez `uvx --isolated --from comfy-cli comfy ...`, korzystając z cache. Po błędzie odświeżenia właściwe polecenie nie jest wykonywane. Nie ma automatycznego użycia starszej wersji w zastępstwie. Nie trzeba osobno aktualizować CLI, ale pierwszy odczyt nowego dnia wymaga dostępu do indeksu pakietów. Lokalizacją środowiska zarządza uv.

## Operacje grafu

`workflow_ls_nodes`, `workflow_slots`, `workflow_validate`, `workflow_apply` i `workflow_capture` odpowiadają poleceniom `comfy workflow`. `file`, `out` i opcjonalny `input` przyjmują pełne ścieżki. `input` wskazuje lokalny zrzut `object_info`; alternatywnie `host` i `port` wskazują API, z którego CLI pobierze katalog. Wersja pierwsza wybiera zawsze środowisko `local`, nie Comfy Cloud.

`workflow_apply` przyjmuje tablicę operacji lub receptę jako dane JSON. Przekazuje ją do CLI przez stdin. Nie generuje skryptów powłoki. CLI zwraca krótkie potwierdzenie (`--ack summary`). Wersjonowanie historii grafów i synchronizacja żywego klienta pozostają kolejnymi etapami.

## Wiedza i utrzymanie

Biblioteki w `vendor/` służą wyłącznie do czytania; ich skille nie są automatycznie aktywowane. `knowledge_read` ogranicza długość wyniku i może wybrać nagłówek po pełnej nazwie lub jednoznacznym początku. Zmiany upstream mogą wymagać aktualizacji wskazówek w naszym skillu.

Biblioteki wiedzy i zależności Node aktualizuje się ręcznie. Skill pozwala zaproponować `update`, gdy ostatnia aktualizacja jest starsza niż dwa dni. CLI odświeża się automatycznie jak opisano wyżej. Błąd lub rozbieżność należy zgłosić użytkownikowi; audyt, naprawa i refaktoryzacja wymagają osobnego polecenia. Nie ma automatycznego cofania ani naprawiania instalacji.

## Weryfikacja

`npm test` sprawdza MCP HTTP, wielu klientów, dystrybucję userscriptu, zdarzenia zakładek, routing i rozłączenia WebSocket, błędy stanu, walidację argumentów, ograniczony odczyt wiedzy oraz wcześniejsze operacje CLI offline. Testy CLI i wiedzy wymagają wcześniejszego `update`. Nie korzystają z GPU. Testy rzeczywistego frontendu opisano w dokumencie mostu.
