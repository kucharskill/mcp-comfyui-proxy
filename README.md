# ComfyUI MCP

Lokalny serwer MCP w Node.js. Udostępnia wybrane operacje oficjalnego `comfy-cli` i fragmenty pobranych bibliotek wiedzy. Pierwsza wersja pracuje na plikach grafów. Nie zmienia otwartego Desktopa i nie uruchamia generowania.

## Uruchomienie

```powershell
npm install
npm start
```

Serwer uruchamia się osobno. Klient MCP łączy się z `http://127.0.0.1:37861/mcp` przez standardowy transport Streamable HTTP. Stdio nie jest obsługiwane. Wiele klientów może korzystać z tego samego procesu. Katalog roboczy jest wykrywany na podstawie lokalizacji skryptu. Narzędzia, opisy i argumenty pochodzą z rejestracji MCP, bez osobnego helpa.

Port można zmienić zmienną środowiskową `COMFY_MCP_PORT`. Serwer nasłuchuje tylko na `127.0.0.1`. Zajęty port powoduje błąd startu, bez samoczynnego wybierania innego portu. Endpoint MCP stosuje walidację Host i Origin z oficjalnego adaptera SDK.

## Userscript

Wklej do Tampermonkey wyłącznie `extension/comfy-loader.user.js`. Ten stały loader rozpoznaje ComfyUI, pobiera kod z `http://127.0.0.1:37861/extension/comfy.user.js` przez `GM_xmlhttpRequest` i wykonuje go przez konstruktor `Function` okna strony (`unsafeWindow`). Parametr czasu i nagłówki odpowiedzi wyłączają cache. Loader nie zapisuje kodu w magazynie Tampermonkey; błędy raportuje w konsoli i nie uruchamia starszej kopii. Zgodność wykonania z ustawieniami Tampermonkey oraz CSP danej strony wymaga sprawdzenia po pierwszej instalacji.

Edytowany kod integracji to `extension/comfy.user.js`; nie instaluj go jako drugiego userscriptu. Obecnie wyłącznie rozpoznaje ComfyUI przez `window.comfyAPI.app.app` albo element startowy `vue-app` z tytułem ComfyUI podczas inicjalizacji, loguje uruchomienie i kończy się z `return false` na innych stronach. Nie otwiera jeszcze WebSocketu ani nie zmienia grafów.

Ten sam serwer udostępnia pełny skrypt pod `/extension/comfy.user.js` i sam nagłówek pod `/extension/comfy.meta.js`. Przy każdym żądaniu czyta plik z dysku i podstawia `@version` z czasu jego modyfikacji w UTC, z dokładnością do milisekund. Obie odpowiedzi wskazują tę samą wersję i mają `Cache-Control: no-store`. Adresy aktualizacji są generowane dla uruchomionego portu. Plik źródłowy nie jest przepisywany przez serwer.

Po edycji pliku integracji wystarczy odświeżyć stronę ComfyUI przez Playwright. Loader pobiera aktualny kod bez udziału mechanizmu aktualizacji Tampermonkey. Przy zmianie portu trzeba zmienić adres w loaderze. WebSocket i obsługa zakładek pozostają kolejnym etapem.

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

`npm test` sprawdza prawdziwe połączenie MCP HTTP, wielu klientów, dystrybucję userscriptu, walidację argumentów, ograniczony odczyt wiedzy, a także atomową edycję, walidację i ponowne użycie recepty przez rzeczywisty CLI na plikach testowych offline. Testy CLI i wiedzy wymagają wcześniejszego `update`. Nie korzystają z GPU.
