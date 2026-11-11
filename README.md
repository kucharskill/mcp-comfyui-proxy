# ComfyUI MCP

Lokalny serwer MCP w Node.js. Udostępnia wybrane operacje oficjalnego `comfy-cli` i fragmenty pobranych bibliotek wiedzy. Pierwsza wersja pracuje na plikach grafów. Nie zmienia otwartego Desktopa i nie uruchamia generowania.

## Uruchomienie

```powershell
npm install
npm start
```

Klient MCP powinien uruchamiać `node` z argumentem `E:/mpc/confyui/src/index.js`. Katalog roboczy jest wykrywany na podstawie lokalizacji skryptu. Protokół korzysta z stdout, komunikat startowy z stderr. Narzędzia, opisy i argumenty pochodzą z rejestracji MCP, bez osobnego helpa.

## Pierwsze użycie

1. `status` wykrywa `uv`, `git` i `comfy` standardową biblioteką `which` oraz pokazuje datę ostatniej aktualizacji.
2. Jawnie wywołane `update` instaluje/aktualizuje `comfy-cli` przez `uv tool install --upgrade`, pobiera biblioteki przez Git i aktualizuje lokalne zależności npm. Wynik zapisuje do `log.json`. Nie instaluje ComfyUI ani modeli. Nie uruchamia skryptów instalacyjnych z repozytoriów wiedzy. Instalator zależności CLI działa zgodnie z mechanizmem uv.
3. `install_skill` z `agent: codex` albo `claude` kopiuje nasz skill do właściwego katalogu użytkownika. Nie rejestruje samego serwera MCP. Inny istniejący skill nie jest nadpisywany.

`uv`, `git`, `node` i `npm` muszą być dostępne dla procesu. Jeśli `comfy` nie jest bezpośrednio dostępne, MCP używa `uv tool run --offline --from comfy-cli comfy`. Nie zakłada lokalizacji instalacji narzędzi i nie zmienia globalnej konfiguracji uv.

## Operacje grafu

`workflow_ls_nodes`, `workflow_slots`, `workflow_validate`, `workflow_apply` i `workflow_capture` odpowiadają poleceniom `comfy workflow`. `file`, `out` i opcjonalny `input` przyjmują pełne ścieżki. `input` wskazuje lokalny zrzut `object_info`; alternatywnie `host` i `port` wskazują API, z którego CLI pobierze katalog. Wersja pierwsza wybiera zawsze środowisko `local`, nie Comfy Cloud.

`workflow_apply` przyjmuje tablicę operacji lub receptę jako dane JSON. Przekazuje ją do CLI przez stdin. Nie generuje skryptów powłoki. CLI zwraca krótkie potwierdzenie (`--ack summary`). Wersjonowanie historii grafów i synchronizacja żywego klienta pozostają kolejnymi etapami.

## Wiedza i utrzymanie

Biblioteki w `vendor/` służą wyłącznie do czytania; ich skille nie są automatycznie aktywowane. `knowledge_read` ogranicza długość wyniku i może wybrać nagłówek po pełnej nazwie lub jednoznacznym początku. Zmiany upstream mogą wymagać aktualizacji wskazówek w naszym skillu.

Nie ma automatycznych aktualizacji. Skill pozwala zaproponować `update`, gdy ostatnia aktualizacja jest starsza niż dwa dni. Błąd lub rozbieżność należy zgłosić użytkownikowi; audyt, naprawa i refaktoryzacja wymagają osobnego polecenia. Nie ma automatycznego cofania ani naprawiania instalacji.

## Weryfikacja

`npm test` sprawdza prawdziwe połączenie MCP stdio, walidację argumentów, ograniczony odczyt wiedzy, a także atomową edycję, walidację i ponowne użycie recepty przez rzeczywisty CLI na plikach testowych offline. Testy wymagają wcześniejszego `update`. Nie korzystają z GPU.
