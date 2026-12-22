# Sparx EA OSLC MCP Server

> 🇬🇧 English version: [README.md](README.md)

MCP server pre Sparx Enterprise Architect cez Pro Cloud Server (PCS) OSLC API. Umožňuje AI agentom čítať a vytvárať obsah EA modelu — packages, elementy, diagramy, väzby, atribúty, operácie, tagované hodnoty, testy, diskusie a ďalší projektový obsah — cez **OSLC HTTP API**. Voliteľne sa pripája aj priamo na MS SQL Server databázu pre operácie ktoré OSLC API nepodporuje (repositioning diagramových objektov, vytváranie model roots).

Nie je spojený so Sparx Systems ani ním schválený; priame zápisy do databázy Sparx neschvaľuje — viď
[Sparx Systems: ochranné známky a priamy prístup k databáze](#sparx-systems-ochranné-známky-a-priamy-prístup-k-databáze).

## Obsah

- [Motivácia a prístup](#motivácia-a-prístup)
- [Príbuzné nástroje](#príbuzné-nástroje)
- [Architektúra](#architektúra)
- [Sparx Systems: ochranné známky a priamy prístup k databáze](#sparx-systems-ochranné-známky-a-priamy-prístup-k-databáze)
- [Požiadavky](#požiadavky)
- [Inštalácia a build](#inštalácia-a-build)
- [Konfigurácia](#konfigurácia)
- [Spustenie](#spustenie)
- [Docker](#docker)
- [Kubernetes](#kubernetes)
- [MCP konfigurácia](#mcp-konfigurácia)
- [Tooly — prehľad](#tooly--prehľad)
- [Auto Layout](#auto-layout)
- [Workflow pre agenta](#workflow-pre-agenta)
- [OSLC API poznámky](#oslc-api-poznámky)
- [Kontext projektu](#kontext-projektu)
- [Licencia](#licencia)

Ďalšie dokumenty:
[Používateľská príručka](docs/USER-GUIDE.sk.md) (asistent a MCP klient krok za krokom, so snímkami obrazovky) ·
[Architektúra](docs/ARCHITECTURE.sk.md) (komponenty, moduly, toky, bezpečnosť) ·
[Znalostná báza](docs/KNOWLEDGE-BASE.sk.md) (metodiky ArchiMate, TOGAF a C4, nahratie do Neo4j, vlastná metodika) ·
[Nasadenie](docs/DEPLOYMENT.md) (pracovná stanica, Docker Compose, Kubernetes, zabezpečenie; anglicky) ·
[Testovacie scenáre](docs/TEST-SCENARIOS.md) (unit testy, živé scenáre, P1 a P2; anglicky) ·
[Evaluácia](docs/EVALUATION.sk.md) (scenáre naživo, výsledky P1 a P2) ·
[Zoznam zmien](CHANGELOG.md) ·
[Asistent modelovania](assistant/README.md).

---

## Motivácia a prístup

### Prečo MCP server a prečo takto

Sparx Enterprise Architect je v mnohých veľkých organizáciách štandardný modelovací nástroj, ale bol
navrhnutý pre človeka pri Windows pracovnej stanici. Jeho jediné oficiálne automatizačné rozhranie, COM
Automation Interface, vyžaduje bežiacu, licencovanú EA na Windows s interaktívnou desktopovou reláciou. To
vylučuje spôsob, akým sa dnes nasadzujú AI agenti: bezstavová služba na Linuxe, škálovaná v Kubernetes,
volaná mnohými používateľmi naraz.

Projekt vyšiel z inej otázky: **čo dokáže agent urobiť s EA modelom bez akejkoľvek inštalácie EA?**
Odpoveďou je tento server. Potrebuje len dve veci, ktoré už existujú všade, kde sa EA používa tímovo:
Pro Cloud Server (PCS) s jeho OSLC REST API a SQL Server databázu za ním. Server samotný je Bun/Node proces
v Debian kontajneri. Žiadna licencia EA, žiadne Windows, žiadny desktop.

Popri tom sa stal aj výskumným nástrojom pre druhú otázku projektu: **ako agentovi povedať, ako má
modelovať**, aby sa držal metodiky organizácie namiesto toho, aby si vymýšľal vlastnú.

### Hľadanie hraníc OSLC API

OSLC API dobre pokrýva čítanie a vytváranie obsahu modelu, ale nikdy nebolo určené na riadenie celého
modelovacieho workflow. Väčšina inžinierskej práce tu išla do presného zmerania, kde končí, a čo s tým.
Každé obmedzenie nižšie bolo overené na živom PCS 6.1 a je zapísané v kóde ako komentár pri kóde, ktorý
ho rieši, aby neskorší čitateľ vedel, čo bolo pozorované a čo predpokladané. Kde OSLC operáciu vôbec nemá,
zapisuje namiesto neho voliteľný `db` toolset do vlastnej databázy repozitára prevádzkovateľa; viď
[Sparx Systems: ochranné známky a priamy prístup k databáze](#sparx-systems-ochranné-známky-a-priamy-prístup-k-databáze).

| Správanie OSLC (namerané) | Čo robí server |
|---|---|
| Prihlasovací token musí byť **prvý** query parameter, inak 401. Tokeny expirujú uprostred relácie. | URL sa skladá ručne s tokenom na začiatku; jeden úzky retry pri 401 sa znovu prihlási a vymení token aj v RDF tele. |
| Stereotyp sa dá nastaviť pri vytvorení a potom je iba na čítanie. | Popisy toolov hovoria „nastav tu alebo nikdy“; DB toolset vie neskôr naviazať skutočný profilový stereotyp. |
| Šesť typov konektorov vracia HTTP 400 (`Abstraction`, `Composition`, `Include`, `Extend`, `Realization`, `Trace`). `Realisation` v britskom pravopise funguje. | Uzavretý zoznam sa vynucuje pred odoslaním; DB toolset pretypuje podporovaný konektor na požadovaný. Tie isté fakty sú v znalostnej báze ako hrany `FALLS_BACK_TO`. |
| Vytvorenie konektora vráti URL **zdrojového elementu**, nie konektora. | S DB toolsetom server dočíta najnovší konektor medzi dvoma koncami podľa `Connector_ID`; bez neho povie, že id je neznáme, namiesto hádania. |
| `cf/diagramobject/` odmietne každý element, ktorý je už na **akomkoľvek** diagrame (409), aj na prázdny diagram, a potichu zahodí zadané súradnice. | S `db` toolsetom umiestnenie zapíše priamo do `t_diagramobjects`, s korektným DUID. 401/403 sa nikdy neobchádzajú. |
| OSLC nevystavuje geometriu, z-order ani smer konektora (`linkedresources` je symetrické) a na diagrame nevypíše objekty typu package. | Smer a geometria sa čítajú z `t_connector` a `t_diagramobjects`. |
| Diagram postavený cez OSLC nemá nakreslené spojnice; EA ich kreslí, len keď človek potiahne elementy na plátno. | Layout engine zapisuje riadky `t_diagramlinks` s výstupnou hranou a lomovými bodmi. |
| Model roots, scenáre use case, vlastníctvo elementov a kompozitné diagramy nemajú žiadnu OSLC cestu. | Samostatné DB tooly (`ea_db_create_model_root`, `ea_db_set_use_case_scenarios`, `ea_db_set_element_properties`, `ea_db_set_diagram_properties`). |
| Kolekcie prichádzajú celé (zoznam diagramov 247 kB), asi polovica riadkov duplicitne. | Stránkovanie na strane servera a deduplikácia podľa GUID so zachovaním najbohatšieho riadku. |

### Priame SQL na krátkom vodítku

Priamy prístup do databázy je jediný spôsob, ako diagram dokončiť, a zároveň najväčší útočný povrch
nasadenia. Preto je sústredený do jedného modulu `src/db-writes.ts`, ktorý je čistý (bez I/O, plne
jednotkovo testovaný) a vynucuje pravidlá za každý zápisový tool namiesto toho, aby sa každému toolu verilo:

- sedem tabuliek na whiteliste; príkaz do inej tabuľky sa odmietne skôr, než opustí proces;
- výhradne parametrizované príkazy z pevných šablón; hodnota sa nikdy nevkladá do textu SQL;
- jedno volanie toolu je jedna transakcia (`SET XACT_ABORT ON`), diagram je buď celý aktualizovaný, alebo nedotknutý;
- výsledky po položkách sa vracajú z tabuľkovej premennej v tom istom round tripe, agent sa dozvie „3 zo 4 zapísané“;
- Windows prihlasovacie údaje idú do Python/pyodbc mostíka cez stdin, nikdy cez argv, lebo argv je viditeľné v zozname procesov.

### Layout ako plnohodnotný problém

Agent dokáže za sekundy vytvoriť správny model a aj tak vyrobiť diagram, ktorý nikto neprečíta. Vlastný
layout EA je dostupný len cez COM, preto si ho server počíta sám a berie ho ako inžiniersky problém s merateľným
výstupom, nie ako kozmetický krok:

- **Typ artefaktu sa rozpoznáva zo zloženia elementov**, nie z typu diagramu EA, lebo v referenčnom modeli
  nemal ani jeden diagram stereotyp a požiadavkové diagramy boli typované `Custom`.
- **Vnorenie sa odvodzuje z dvoch signálov** s definovanou prednosťou: explicitný modelový vzťah
  (Aggregation, Composition, Nesting) prebíja prekrývajúce sa obdĺžniky, lebo na diagrame, ktorý už server
  rozložil, sú obdĺžniky jeho vlastný predchádzajúci výstup a spoliehať sa na ne by zacementovalo zlý beh.
- **Zložené grafy a dráhy** rieši ELK, jediný engine, ktorý zvládne oboje jedným mechanizmom; ArchiMate
  pohľady používajú deterministický engine riadkov po vrstvách, lebo silové a Sugiyama layouty dali elementy
  jednej vrstvy na štyri rôzne výšky.
- **Prekryv je tvrdá chyba.** Layout sa skóruje pred zápisom; ak sa dva listy prekrývajú, celý layout sa
  prepočíta so širším rozstupom (1,5×, 2×, 2,5×). Boxy sa nikdy neodstrkujú dodatočne, lebo to vie vytlačiť
  dieťa z jeho kontajnera.
- **Scorecard** (`overlappingPairs`, `aspectRatio`, `gapVariance`, `linesThroughBoxes`) sa počíta z tých
  istých súradníc, ktoré sa zapisujú, takže „čitateľné a neprehustené“ sú čísla porovnateľné medzi behmi.
- **Politika sú dáta, protokol je kód.** Rozstupy, rozmery, pásma z-orderu a engine pre profil žijú v
  znalostnej báze a menia sa bez releasu. To, ako EA ukladá DUID alebo hodnotu `EDGE=`, ostáva v kóde, lebo
  zlá hodnota by tam poškodila zápis.

### Metodika, po ktorej agent kráča, nie ju číta

Druhou výskumnou otázkou bolo, ako prinútiť agenta modelovať tak, ako modeluje organizácia. Prvý pokus,
plochý zoznam pravidiel, zlyhal predvídateľne: aby agent našiel tri pravidlá platné pre krok, na ktorom
stojí, musel prečítať všetky, a väčšinou to neurobil. Znalostná báza je preto **graf s jedným koreňom** v Neo4j:

- **Tri vetvy, dve z nich verejné.** *Platforma* (ktoré typy elementov, konektorov a diagramov tento PCS
  prijíma, generované z resource shapes PCS, takže sa nemôže rozísť s realitou), *layout* (ako sa kreslí) a
  *metodika* (ako modeluje vaša organizácia). Krok metodiky odkazuje na typy z platformovej vetvy, nedeklaruje
  si vlastné. Vďaka tomu sa dá server zverejniť s úplnou platformovou a layoutovou znalosťou a bez
  proprietárnej metodiky, a vlastná metodika sa dá pridať bez zmeny kódu.
- **Progresívne odkrývanie.** `ea_rules_guidance()` vráti len názvy a ciele krokov. S frázou úlohy vráti
  presne jeden krok: jeho pravidlá, povolené typy, typ diagramu, layout profil a nasledujúci krok. Žiadne
  volanie nevráti celý graf.
- **Viacjazyčné aliasy.** Kľúče krokov sú anglické, analytici píšu po slovensky. Obe strany sa normalizujú
  (bez diakritiky, bez stopslov), takže „potrebujem datovy model“ trafí `data_model`.
- **Dvaja konzumenti.** Agent číta prozaické pravidlá, layout engine číta číselné. Layout nikdy nezávisí od
  toho, či agent niečo prečítal, preto ostáva deterministický.
- **Metodiku nemožno potichu preskočiť.** Skorší návrh delegoval znalostnú bázu na iný MCP server, a vždy,
  keď bol ten server nedostupný, metodika sa jednoducho nekonzultovala. Teraz každý popis vytváracieho toolu
  začína `[METHODOLOGY REQUIRED]`, inštrukcie servera hovoria to isté a pravidlá sú vystavené aj ako MCP
  resources, ktoré klient načíta bez toho, aby sa model rozhodol zavolať tool.

### Jeden server, mnoho používateľov

Jeden proces drží jedného PCS klienta. Pre jedného agenta v chate je to správne, pre aplikáciu volajúcu
server za mnohých používateľov naraz nie: `ea_set_model` jedného volajúceho prepol model všetkým ostatným
volaniam v lete. Požiadavky s hlavičkou `X-EA-Model`, `X-EA-Token` alebo `X-EA-Isolated` preto bežia vo
vlastnom kontexte (cez `AsyncLocalStorage`) a odmietnutý token volajúceho sa vráti ako 401 namiesto tichého
nahradenia servisným účtom.

Požiadavky, ktoré majú bežať pod konkrétnym človekom, idú o krok ďalej: aplikácia prihlási používateľa cez
`ea_login`, dostane nepriehľadné ID relácie a posiela ho späť v `X-EA-Session`. PCS aj SQL Server potom vidia
práva tohto používateľa, nie servisného účtu; s `EA_REQUIRE_SESSION=true` sa bez takej relácie do EA nedostane
nič ([Relácie používateľov](#relácie-používateľov-ea_require_session)).

### V číslach

| | |
|---|---|
| MCP tooly | 86 v siedmich toolsetoch (54 zapnutých štandardne; toolsety `db`, `raw` a `rules` sa zapínajú explicitne) |
| Zdrojový kód | asi 18 200 riadkov TypeScriptu (13 800 bez komentárov a prázdnych riadkov), z toho 3 000 v layout engine a 2 800 v znalostnej báze; asistent asi 2 000 (API v Pythone a UI v Reacte) |
| Testy | 455 pre server a 73 pre asistenta, bežia bez databázy, PCS aj LLM |
| Overené na | Sparx Pro Cloud Server 6.1.165 a 6.1.168 |
| Overenie naživo | 16 typov diagramov a všetky tooly proti živému PCS; 18 chýb nájdených a opravených; asistent so znalostnou bázou metodiky a bez nej (P1, P2) — [docs/EVALUATION.sk.md](docs/EVALUATION.sk.md) |

## Príbuzné nástroje

K októbru 2026 existuje viac MCP serverov pre Sparx Enterprise Architect. Líšia sa najmä tým,
kde bežia a ako sa dostanú k modelu.

| | Tento server | [Sparx Systems Japan MCP](https://www.sparxsystems.jp/en/MCP/) | [AI Power Tools for EA](https://sparxservices.com/ai-power-tools/) | Čítačky `.qea` / databázy ([1](https://github.com/mm6502/enterprise-architect-mcp), [2](https://github.com/knglumt/sparxea-mcp-server)) |
|---|---|---|---|---|
| Beží | ako služba (Docker, Kubernetes); Streamable HTTP alebo stdio | v bežiacom EA na Windows; stdio | vedľa bežiaceho EA na Windows (COM); stdio | kdekoľvek; stdio |
| K modelu ide cez | Pro Cloud Server OSLC API, voliteľne SQL Server | add-in v EA | COM | súbor `.qea` alebo ODBC |
| Potrebuje | licencovaný PCS s OSLC | EA (nie 17.2) na Windows | EA na Windows | export do súboru alebo prístup k DB |
| Viac používateľov na jednom serveri | áno, model a token pre každú požiadavku | nie | nie | nie |
| Zapisuje do modelu | áno | áno (treba zapnúť) | áno | nie |
| Automatický layout | vlastné engine-y so scorecardom kvality | spojnice vedie agent | vstavaný layout EA | nie |
| Obrázok diagramu pre agenta | nie | áno | áno | nie |
| Metodika | znalostná báza v grafe, krok po kroku | prompty pre UML, SysML, BPMN, ArchiMate | skills, pravidlá ArchiMate | nie |
| Licencia | zdarma na výskum, komerčne na zmluvu | zdarma vrátane komerčného použitia | proprietárna | EUPL-1.2 / MIT |

Kedy ktorý:

- **Jeden architekt vo vlastnom EA na Windows** — desktopový doplnok. Server Sparx Systems Japan
  je oficiálny a bezplatný.
- **Otázky len na čítanie nad exportovaným modelom** — čítačka `.qea`.
- **Tím, webový agent alebo aplikácia, ktorá modeluje za svojich používateľov** nad zdieľaným
  repozitárom — tento server. Nepotrebuje EA ani Windows vedľa agenta a ako jediný z nich
  zapisuje do modelu pri obsluhe viacerých používateľov.

Oba druhy sa dopĺňajú: desktopové doplnky pracujú s tým, čo má architekt otvorené v EA, tento
server so zdieľaným repozitárom za ním.

Čo bolo otestované proti živému serveru a s akým výsledkom, je v [docs/EVALUATION.sk.md](docs/EVALUATION.sk.md).

---

## Architektúra

```
AI Agent (Claude / GPT / ...)
        │ MCP (stdio alebo streamable-http)
        ▼
  EA MCP Server (tento projekt)
        │ HTTPS OSLC REST
        ▼
  Sparx EA Pro Cloud Server
        │
        ▼
  EA Model (MS SQL Server) ◄── voliteľne aj priamo, cez most pyodbc
```

Komponenty, moduly, znalostná báza, asistent a bezpečnosť podrobne:
[docs/ARCHITECTURE.sk.md](docs/ARCHITECTURE.sk.md).

Server primárne komunikuje **cez OSLC REST API** PCS. Priame SQL spojenie (`db` toolset) je voliteľné — aktivuje sa keď sú nastavené `EA_DB_SERVER` a `EA_DB_DATABASE`.

### Overená verzia PCS

`6.1.165.3040` / `6.1.168.3080` (Sparx Pro Cloud Server)

Overené sú len tieto verzie. OSLC časť stojí na zverejnenom OSLC rozhraní. `db` toolset stojí na
schéme repozitára, ktorú Sparx nezverejňuje, a na priamom prístupe k SQL Serveru, ktorý hostovaný
repozitár nemusí poskytovať; pred použitím s inou verziou Enterprise Architect alebo Pro Cloud
Servera ho treba overiť.

### Podporované transporty

| Transport | Popis |
|-----------|-------|
| `stdio` | Default — pre lokálne MCP klienty (Claude Desktop, OpenCode, Cursor) |
| `streamable-http` | Pre K8s deployment — `POST/GET/DELETE /mcp` |

---

## Sparx Systems: ochranné známky a priamy prístup k databáze

Tento projekt nie je spojený so spoločnosťou Sparx Systems Pty Ltd a nie je ňou schválený,
podporovaný ani certifikovaný. Sparx Systems, Enterprise Architect a Pro Cloud Server sú ochranné
známky spoločnosti Sparx Systems Pty Ltd; tu sa používajú len na označenie produktu, s ktorým server
pracuje.

Server pracuje cez OSLC API Pro Cloud Servera, ktoré Sparx na takýto prístup ponúka. Enterprise
Architect nespúšťa a neobsahuje žiadny softvér Sparx.

Voliteľný `db` toolset číta a zapisuje priamo do databázy repozitára (SQL Server). **Priame zápisy
do databázy Sparx Systems neschvaľuje a môžu ovplyvniť váš support agreement so Sparx.** Schéma
repozitára nie je zverejnené rozhranie a medzi verziami sa môže meniť. Toolset je preto predvolene
vypnutý. Či ho zapnúť, rozhoduje prevádzkovateľ servera, na vlastné riziko: repozitár zálohovať a
najprv vyskúšať na testovacom repozitári. So zapnutým toolsetom server toto upozornenie zopakuje
pri štarte, v `ea_get_capabilities` a v popise `ea_db_status`.

---

## Požiadavky

- Node.js 20+ alebo Bun 1.x
- Prístup na Sparx EA Pro Cloud Server s povoleným OSLC endpointom
- OSLC konto (username + password) s právami na čítanie/zápis modelu
- *(voliteľne)* MS SQL Server prístup pre `db` toolset

### Edícia Pro Cloud Servera

- S reláciami používateľov v režime `user` (`EA_OSLC_AUTH=user`) sa každý človek prihlasuje do OSLC
  vlastným kontom, každý má vlastnú OSLC reláciu. Funguje s každou edíciou PCS, ktorá ponúka OSLC.
- Zdieľaný servisný účet a `EA_OSLC_AUTH=sql-gated` vedú mnoho ľudí cez jedno OSLC konto. Používať
  ich s edíciou PCS **Team Server alebo Enterprise**, ktoré licencujú neobmedzený počet používateľov;
  licencia na reláciu (Token) by ich započítala ako jedného. Edíciu Token už Sparx neponúka.
- Team Server dovoľuje najviac sedem modelov s Pro funkciami (OSLC, WebEA), Enterprise je bez limitu.
- Edície a ich limity určuje Sparx; aktuálne podmienky overte u Sparx Systems alebo predajcu.

---

## Inštalácia a build

```bash
npm install
npm run build
```

Alebo s Bun:

```bash
bun install
bun run build
```

---

## Konfigurácia

Vytvor `.env` podľa `.env.example`:

```bash
cp .env.example .env
```

### Povinné premenné

| Premenná | Popis | Príklad |
|----------|-------|---------|
| `EA_PCS_BASE_URL` | Base URL PCS (bez trailing slash) | `https://ea.example.com` |
| `EA_PCS_MODEL` | Názov modelu v PCS | `DemoModel` |
| `EA_PCS_USERNAME` | OSLC používateľské meno | `your-username` |
| `EA_PCS_PASSWORD` | OSLC heslo | `your-password` |

> **Heslá s `$` patria do jednoduchých úvodzoviek** (`EA_PCS_PASSWORD='ab$cd'`). Bun — runtime
> `npm start` aj Docker obrazu — načíta `.env` sám a v hodnotách bez úvodzoviek alebo v dvojitých
> rozbalí `$MENO` ako premennú. Heslo `ab$cd` tak príde na server ako `ab` a PCS prihlásenie
> odmietne (422, potom 401 na každom čítaní). Pod Node s `dotenv` sa to neprejaví, preto to
> testy nezachytia. Premenných zo secretu v Kubernetes sa to netýka.

### Voliteľné premenné — OSLC

| Premenná | Default | Popis |
|----------|---------|-------|
| `EA_PCS_TOKEN` | — | Pre-existing OSLC token (preskočí login) |
| `EA_AUTO_LOGIN` | `true` | Automatický login pred prvým requestom |
| `EA_READ_ONLY_MODE` | `false` | `true` = vypne všetky write tooly |
| `EA_WRITE_SCOPE` | — | Predvolený rozsah zápisu: `pk_{GUID},…`. Zápis prejde, len keď to, čo mení, leží v podstrome niektorého z týchto balíkov. Požiadavku s `X-EA-Write-Scope` riadi jej hlavička. Nečitateľná hodnota zastaví štart. Potrebuje `db` toolset. Viď [Izolácia požiadaviek](#izolácia-požiadaviek-viac-klientov-na-jednom-serveri). |
| `EA_TOOLSETS` | `status,discovery,read,write` | Aktívne toolsety. `all` zapne aj `raw` a `db`. |
| `EA_REQUEST_TIMEOUT_MS` | `30000` | HTTP timeout v ms |
| `EA_WEBEA_BASE_URL` | — | Base URL WebEA pre generovanie odkazov |
| `EA_WEBEA_ITEM_URL_TEMPLATE` | — | Template WebEA odkazu; placeholdery: `{guid}`, `{resourceUrl}`, `{title}` |
| `STREAMABLE_HTTP` | `false` | `true` = HTTP transport |
| `HOST` | `127.0.0.1` | Bind adresa pre HTTP transport |
| `PORT` | `3003` | Port pre HTTP transport |
| `EA_MCP_AUTH_TOKEN` | — | Bearer token, ktorý musí niesť každý `POST /mcp` (aspoň 16 znakov); bez neho server prijme každého. Viď [Nasadenie, zabezpečenie](docs/DEPLOYMENT.md#6-hardening-a-shared-installation). |
| `EA_MCP_CLIENTS` | — | Aplikácie, ktoré smú volať `POST /mcp`, každá s vlastným tokenom: `assistant:<sha256 jeho tokenu>,chat:<sha256>`. Server drží len hashe. Viď [Relácie používateľov](#relácie-používateľov-ea_require_session). |
| `EA_REQUIRE_SESSION` | `false` | `true`: každé volanie do EA musí niesť reláciu používateľa (`X-EA-Session` alebo `X-EA-User`/`X-EA-Password`); servisný účet sa pre používateľské volania nepoužije nikdy. Priložený asistent zatiaľ používateľov neprihlasuje — preň nechať `false`. |
| `EA_OSLC_AUTH` | `user` | Ako relácia preukáže používateľa voči PCS: `user` (vlastné EA heslo používateľa) alebo `sql-gated` (preukáže ho SQL Server prihlásenie, OSLC cez servisný účet v rámci SQL práv používateľa). Viď [Relácie používateľov](#relácie-používateľov-ea_require_session). |
| `EA_SESSION_TTL_MS` | `1800000` | Platnosť relácie bez aktivity (najviac 8 h celkovo) |
| `EA_LOG_HTTP` | `false` | `true` = loguje každú požiadavku na PCS (metóda, URL s tokenom ako `***`, status) |

### Voliteľné premenné — priame DB spojenie (`db` toolset)

Aktivuje sa automaticky keď sú nastavené `EA_DB_SERVER` + `EA_DB_DATABASE`. Pridaj `db` do `EA_TOOLSETS`.

| Premenná | Default | Popis |
|----------|---------|-------|
| `EA_DB_SERVER` | — | MS SQL Server hostname alebo IP |
| `EA_DB_PORT` | `1433` | SQL Server port |
| `EA_DB_DATABASE` | — | Názov EA databázy |
| `EA_DB_USER` | — | SQL login (vynechaj pre Windows Integrated Auth) |
| `EA_DB_PASSWORD` | — | SQL heslo |
| `EA_DB_DOMAIN` | — | Windows doména pre NTLM auth (napr. `CORP`) — nefunguje v Linuxovom kontajneri |
| `EA_DB_TRUST_SERVER_CERTIFICATE` | `true` | Dôveruj self-signed certifikátu |
| `EA_DB_CONNECT_TIMEOUT_MS` | `15000` | Connection timeout |
| `EA_DB_REQUEST_TIMEOUT_MS` | `30000` | Query timeout |

### CLI argumenty

CLI argumenty majú prednosť pred `.env`:

```bash
node dist/index.js \
  --base-url=https://ea.example.com \
  --model=DemoModel \
  --username=your-username \
  --password="your-password" \
  --toolsets=status,discovery,read,write,db
```

Všetky CLI argumenty: `--base-url`, `--model`, `--token`, `--username`, `--password`, `--auto-login`, `--read-only`, `--toolsets`, `--host`, `--port`, `--streamable-http`, `--webea-base-url`, `--webea-item-url-template`, `--request-timeout-ms`, `--db-server`, `--db-port`, `--db-database`, `--db-user`, `--db-password`, `--db-domain`, `--db-trust-cert`, `--db-connect-timeout-ms`, `--db-request-timeout-ms`

---

## Spustenie

```bash
# stdio (default)
node dist/index.js

# Streamable HTTP
STREAMABLE_HTTP=true node dist/index.js

# Vývoj s live reload (Bun)
bun run dev
```

---

## Docker

```bash
# Build
docker build -t ea-mcp:latest .

# Run
docker run --rm -it --env-file .env -p 3003:3003 ea-mcp:latest

# Docker Compose
docker compose up -d --build
docker compose logs -f ea-mcp
```

`docker-compose.yml` spúšťa aj lokálny Neo4j pre znalostnú bázu s predvoleným heslom
(`NEO4J_AUTH`). Pred čímkoľvek iným než lokálnym vývojom ho zmeň.

---

## Kubernetes

Manifesty sú v `k8s/`, default namespace `ea-mcp`.

| Súbor | Popis |
|-------|-------|
| `namespace.yaml` | Namespace definícia |
| `configmap.yaml` | Nekritická konfigurácia (model, toolsets, transport) |
| `secret.example.yaml` | Vzor pre secret (credentials) — **nesmie byť commitnutý** |
| `deployment.yaml` | Deployment definícia |
| `service.yaml` | ClusterIP service |
| `ingress.yaml` | Ingress pravidlá |
| `hpa.yaml` | Horizontal Pod Autoscaler |
| `kustomization.yaml` | Kustomize overlay |

### Nasadenie

```bash
# 1. Priprav secret (skopíruj a vyplň credentials)
cp k8s/secret.example.yaml k8s/secret.yaml
# Nastav EA_PCS_USERNAME, EA_PCS_PASSWORD v secret.yaml

# 2. Nasaď cez PowerShell
./k8s/deploy.ps1 -Image "ea-mcp:latest" -SecretFile "k8s/secret.yaml"

# Alebo cez kubectl + kustomize
kubectl apply -f k8s/secret.yaml
kubectl apply -k k8s

# Zrušenie
./k8s/undeploy.ps1
```

---

## MCP konfigurácia

### Stdio (lokálne)

Pre Claude Desktop, OpenCode, Cursor — pridaj do konfigurácie MCP klienta:

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "command": "node",
      "args": ["/path/to/ea-mcp/dist/index.js"],
      "env": {
        "EA_PCS_BASE_URL": "https://ea.example.com",
        "EA_PCS_MODEL": "DemoModel",
        "EA_PCS_USERNAME": "your-username",
        "EA_PCS_PASSWORD": "your-password",
        "EA_AUTO_LOGIN": "true",
        "EA_TOOLSETS": "status,discovery,read,write"
      }
    }
  }
}
```

### Streamable HTTP (K8s / remote)

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "type": "streamable-http",
      "url": "http://ea-mcp.ea-mcp.svc.cluster.local:3003/mcp"
    }
  }
}
```

### Izolácia požiadaviek (viac klientov na jednom serveri)

Server drží jeden EA klient pre celý proces. Bez ďalších hlavičiek sú aktívny model a OSLC token
**spoločné** pre všetkých volajúcich — `ea_set_model` jedného klienta prepne model všetkým (a DB tooly,
ktorých databáza sa riadi modelom, s ním). Pre jedného agenta (stdio, chat) je to v poriadku; pre
aplikáciu, ktorá volá server súbežne za viacerých používateľov, nie.

Požiadavka sa stane **izolovanou**, keď nesie niektorú z hlavičiek:

| Hlavička | Význam |
|---|---|
| `X-EA-Model: DemoModel` | model len pre túto požiadavku |
| `X-EA-Token: <oslc token>` | vlastný OSLC token volajúceho len pre túto požiadavku |
| `X-EA-Isolated: true` | izolovať bez prepísania čohokoľvek |
| `X-EA-Write-Scope: pk_{GUID},pk_{GUID}` | zapisovať len do podstromov týchto balíkov (napr. TO-BE model vedľa AS-IS zákazníka) |
| `X-EA-Session: <id>` | relácia používateľa z `ea_login` (viď nižšie) |
| `X-EA-User` / `X-EA-Password` | prihlásiť sa ako tento používateľ (klient, ktorý nedrží reláciu, napr. chatovací front end) |

**Rozsah zápisu.** S `X-EA-Write-Scope` (alebo `EA_WRITE_SCOPE`) server každý zápis najprv overí: z čoho
nástroj zapisuje, určí balík (prvok a atribút → balík prvku, diagram → jeho balík, väzba → balík zdrojového
prvku, vytvorenie → rodič) a zápis odmietne, ak balík neleží v podstrome niektorého povoleného koreňa.
Umiestnenie prvku z AS-IS na diagram v TO-BE prejde, lebo zapisuje len diagram. Keď sa cieľ určiť nedá
(neznámy identifikátor, surové RDF v `ea_create_resource`, `ea_raw_request` inou metódou než GET, chýbajúci
`db` toolset), zápis sa odmietne. Nečitateľná hlavička odmietne každý zápis.

V izolovanej požiadavke `ea_set_model` a `ea_login` s explicitnými údajmi menia **len tú požiadavku**,
nikdy zdieľaný stav. Izolovaná požiadavka bez vlastného tokenu použije zdieľaný token servisného účtu.
Keď PCS odmietne token volajúceho (401), server sa **neprihlási** servisným účtom namiesto neho — vráti 401,
aby sa volajúci prihlásil znova (inak by sa potichu vymenila identita).

Hlavičky `X-EA-*` nie sú autentifikácia — kto ich pošle, s tým server pracuje. Smie ich posielať iba
dôveryhodný klient, ktorý sa preukáže bearer tokenom (`EA_MCP_AUTH_TOKEN` alebo `EA_MCP_CLIENTS`).

### Relácie používateľov (`EA_REQUIRE_SESSION`)

Používateľ sa do EA prihlási sám, v ktorejkoľvek aplikácii, a server potom pracuje v PCS aj v SQL Serveri
**s jeho právami**, nie s technickým účtom. Postup je pre každého klienta rovnaký:

1. Aplikácia sa preukáže vlastným bearer tokenom (`EA_MCP_CLIENTS`).
2. Zavolá `ea_login(username, password)` s údajmi, ktoré zadal používateľ. Server sa prihlási do PCS, skúsi aj
   SQL prihlásenie `DOMÉNA\meno` (`EA_DB_DOMAIN`) a vráti **len** `sessionId`. Token PCS ani heslo zo servera
   neodchádzajú.
3. Každé ďalšie volanie pošle `X-EA-Session: <sessionId>`. Relácia patrí aplikácii, ktorá ju založila,
   platí 30 minút od poslednej aktivity (najviac 8 h); `ea_logout` ju ukončí.
4. Klient, ktorý nedrží stav (chatovací front end s premennými pre každého používateľa), posiela
   `X-EA-User`/`X-EA-Password`; server z nich spraví tú istú reláciu a prihlási sa len raz.

S `EA_REQUIRE_SESSION=true` volanie bez relácie odmietne každý nástroj okrem `ea_login`, `ea_logout`,
`ea_status`, `ea_get_capabilities` a čítania metodiky — bez náhradného servisného účtu, auto-loginu
či `Trusted_Connection`. Keď používateľ nemá na niečo práva, nástroj to povie („Your EA account has no
permission for this. Ask EA support“); práva prideľuje správca EA. Opakované zlé heslá sa pribrzďujú, aby sa
doménový účet nezamkol. Heslá ani tokeny nie sú vo výsledkoch ani v logu; audit log zapíše aplikáciu,
používateľa, nástroj a výsledok. Relácie sú v pamäti procesu (reštart = odhlásenie všetkých); pri viacerých
replikách treba spoločné úložisko.

Prechod: s `EA_REQUIRE_SESSION=false` relácie fungujú popri doterajšom spôsobe (`X-EA-Token`, servisný účet)
— klienti sa prepnú a potom sa voľba zapne.

**Ako sa používateľ preukáže PCS (`EA_OSLC_AUTH`).** PCS cez OSLC prijíma len meno a EA heslo (nie Windows
SSO ani OpenID), a to väčšina ľudí nepozná (do desktopového klienta sa hlásia cez Windows). Preto dva režimy:
- `user` — používateľ pošle svoje EA heslo, OSLC beží pod ním. Čisté, ale potrebuje EA heslá.
- `sql-gated` — totožnosť **preukáže SQL Server** (doménové heslo, ktoré ľudia majú). `ea_login` prihlási
  používateľa do SQL, z jeho roly na danom modeli (čítanie/zápis) určí rozsah a OSLC spustí cez servisný
  účet **len v rámci tohto rozsahu a modelu** — teda nikdy viac, než mu už dáva jeho SQL login. Žiadne EA
  heslo. Dočasné riešenie, kým PCS neponúkne Windows/OpenID prihlásenie pre OSLC; potrebuje `db` toolset.

V `sql-gated` DB nástroje bežia pod používateľom (práva vynucuje SQL) a OSLC zápis pod servisným účtom sa
odmietne, ak používateľ nemá na modeli SQL zápis. PCS takéto zápisy eviduje pod servisným účtom; skutočného
používateľa nesie pole autora a audit log. Relácia je viazaná na jeden model.

---

## Tooly — prehľad

Server poskytuje tooly rozdelené do 6 toolsetov. Aktívne toolsety sa konfigurujú cez `EA_TOOLSETS`. Toolsety `raw` a `db` sú vypnuté štandardne.

### Status toolset

| Tool | Popis |
|------|-------|
| `ea_status` | Stav pripojenia, aktívny model, token, povolené toolsety. Volaj ako prvý na overenie konfigurácie. |
| `ea_get_capabilities` | Čo server vie a nevie — OSLC natívne + stav DB toolsetu. Skontroluj pred operáciami s diagramami. |
| `ea_set_model` | Prepne aktívny model. Použi keď `EA_PCS_MODEL` nie je nastavený v env. V izolovanej požiadavke (`X-EA-*`, pozri [Izolácia požiadaviek](#izolácia-požiadaviek-viac-klientov-na-jednom-serveri)) platí len pre ňu. |
| `ea_build_webea_link` | Vygeneruje klikateľný WebEA odkaz pre package/element/diagram. |
| `ea_login` | Prihlásenie a získanie OSLC tokenu. Volaj keď `EA_AUTO_LOGIN=false` alebo po expirácii tokenu (HTTP 401). Z aplikácie s vlastným klientskym tokenom prihlási používateľa a vráti namiesto toho ID relácie (viď [Relácie používateľov](#relácie-používateľov-ea_require_session)). |
| `ea_logout` | Ukončí reláciu používateľa, ktorú požiadavka nesie (`X-EA-Session`). |

### Discovery toolset

| Tool | Popis |
|------|-------|
| `ea_get_service_provider` | Raw OSLC Service Provider XML — na debugovanie. |
| `ea_get_service_provider_summary` | Prehľad dostupných OSLC endpointov a creation factory paths. |
| `ea_get_resource_shape` | OSLC Resource Shape, ktorý PCS zverejňuje, ako JSON: každá vlastnosť, ktorú prijme, či je povinná alebo iba na čítanie, jej povolené hodnoty. Pozri ju pred zápisom hodnoty, ktorou si nie si istý. |

### Read toolset

#### Vyhľadávanie a zoznamy

| Tool | Popis |
|------|-------|
| `ea_find_model_roots` | Nájde model root packages (`mr_{GUID}`). **Nutné pred vytváraním root packages.** |
| `ea_list_packages` | Zoznam packages. Filter: `dcterms:title="Moj Package"` alebo `ss:parentresourceidentifier="mr_..."` |
| `ea_list_elements` | Zoznam elementov. Filter: `dcterms:type="Class"`, `ss:parentresourceidentifier="pk_..."` |
| `ea_list_diagrams` | Zoznam diagramov. Vracia `dg_{GUID}` potrebný pre pridávanie elementov. |
| `ea_search_items` | Všeobecné OSLC vyhľadávanie cez všetky typy zdrojov. |

#### Detail záznamu

| Tool | Popis |
|------|-------|
| `ea_get_package_details` | Detaily jedného package podľa resource path. |
| `ea_get_element_details` | Detaily jedného elementu — typ, stereotype, popis, parent. |
| `ea_get_diagram_details` | Detaily jedného diagramu. |
| `ea_get_item_details` | Univerzálny get pre akýkoľvek typ zdroja. |
| `ea_get_diagram_objects` | Prvky umiestnené na diagrame (`el_{GUID}` a názov), na prečítanie pred pridávaním ďalších, aby nevznikla chyba 409. |

#### Sub-resource read

| Tool | Endpoint | Popis |
|------|----------|-------|
| `ea_get_linked_resources` | `linkedresources/{el}/` | Všetky väzby elementu (prichádzajúce aj odchádzajúce). |
| `ea_get_nested_resources` | `nestedresources/{id}/` | Priame deti package/elementu (hierarchia). |
| `ea_get_element_attributes` | `attributes/{el}/` | Atribúty elementu (`at_{GUID}`). |
| `ea_get_element_operations` | `operations/{el}/` | Operácie elementu (`op_{GUID}`). |
| `ea_get_tagged_values` | `taggedvalues/{id}/` | Tagged values na package/element/atribút/operácii. |
| `ea_get_tests` | `tests/{id}/` | Testovacie záznamy. |
| `ea_get_discussions` | `discussions/{id}/` | Review komentáre a diskusie. |
| `ea_get_resource_allocations` | `resourceallocations/{id}/` | Alokácie zdrojov (kto/čas/percent). |
| `ea_get_maintenance_items` | `changes/`, `defects/`, `issues/`, `tasks/`, ... | Maintenance položky podľa typu. |
| `ea_get_project_management_items` | `efforts/`, `risks/`, `metrics/` | PM položky — úsilie, riziká, metriky. |
| `ea_list_link_types` | `lt/` | Všetky connector typy dostupné na tomto PCS. |
| `ea_get_element_features` | `features/{el}/` | Atribúty aj operácie prvku jedným volaním. |

### Write toolset

#### Štruktúra modelu

| Tool | Popis | Vracia |
|------|-------|--------|
| `ea_create_package` | Vytvorí package (vrstvu/modul). Parent: `mr_...` alebo `pk_...` | `pk_{GUID}` |
| `ea_create_element` | Vytvorí element (Class, Component, Actor, UseCase, Interface, ...). Parent: `pk_...` | `el_{GUID}` |
| `ea_create_diagram` | Vytvorí diagram (Class, Use Case, Sequence, Component, ...). Parent: `pk_...` | `dg_{GUID}` |
| `ea_create_basic_resource` | Low-level create s explicitným `dctermsType` a `resourceTypeUri`. | — |
| `ea_check_write` | Spustí vlastné kontroly zapisovacieho toolu nad jeho argumentmi bez zápisu: typ profilu existuje, názov pod rodičom nie je obsadený. | — |

#### Väzby (connectors)

| Tool | Endpoint | Popis |
|------|----------|-------|
| `ea_create_connector` | `cf/resourcelink/` | Vytvorí väzbu medzi dvomi elementmi. **Overené na PCS 6.1.** PCS identitu novej väzby nevracia; s `db` toolsetom ju server dočíta (najvyššie `Connector_ID` medzi koncami daného typu) a vráti `connector.connectorGuid` = `con_{GUID}`. |

**Podporované typy connectorov (HTTP 201):**
`Aggregation`, `Assembly`, `Association`, `Collaboration`, `CommunicationPath`, `Connector`, `ControlFlow`, `Delegate`, `Dependency`, `Deployment`, `ERLink`, `Extension`, `Generalization`, `InformationFlow`, `Instantiation`, `InterruptFlow`, `Manifest`, `Nesting`, `NoteLink`, `ObjectFlow`, `Package`, `ProtocolConformance`, `ProtocolTransition`, `Realisation` (**nie** Realization!), `Sequence`, `StateFlow`, `Substitution`, `Usage`, `UseCase`

**Nepodporované (HTTP 400):** `Abstraction`, `Composition`, `Include`, `Extend`, `Realization`, `Trace` — vytvor
najbližší podporovaný typ a pretypuj ho cez `ea_db_set_connector_properties`: `Dependency` → `Abstraction` + «trace»,
`UseCase` + SubType `Includes`/`Extends` → «include»/«extend», `Aggregation` + SubType `Strong` → kompozícia.

#### Detail elementu

| Tool | Endpoint | Vracia | Popis |
|------|----------|--------|-------|
| `ea_create_attribute` | `cf/attribute/` | `at_{GUID}` | Atribút na elemente (name: String). |
| `ea_create_operation` | `cf/operation/` | `op_{GUID}` | Operácia/metóda na elemente. |
| `ea_create_operation_parameter` | `cf/operationparameter/` | `pr_{GUID}` | Parameter operácie. Vyžaduje `op_{GUID}`. |
| `ea_create_tagged_value` | `cf/taggedvalue/` | `tv_{GUID}` | Tagged value na package/element/`at_`/`op_`. |

#### Diagramy — umiestnenie elementov

| Tool | Popis |
|------|-------|
| `ea_place_on_diagram_raw` | OSLC-only umiestnenie cez `pu/resource/`. **Na PCS 6.1 nefunkčné** (endpoint odmieta `ss:linkedresources`); ponechané pre iné verzie PCS. |
| `ea_add_element_to_diagram` | Pridanie jedného elementu na diagram cez `cf/diagramobject/`. Overené na PCS 6.1. |
| `ea_add_elements_to_diagram` | Hromadné pridanie elementov — efektívnejšie ako volanie v slučke. Element, ktorý OSLC odmietne (409 — už je na inom diagrame; 400/422 — napr. z iného balíka), umiestni cez `db` toolset. `forceDb=true` umiestni všetko cez DB a zachová súradnice (OSLC ich zahodí). Pri 401/403 sa DB nepoužije — zápis nesmie obísť oprávnenia. |

#### Projektový obsah

| Tool | Endpoint | Popis |
|------|----------|-------|
| `ea_create_discussion` | `cf/discussion/` | Review komentár. Vyžaduje: creator, status, priority. |
| `ea_create_discussion_reply` | `cf/reply/` | Odpoveď na existujúcu diskusiu. |
| `ea_create_test` | `cf/test/` | Testovací záznam. Vyžaduje: testType, classType, status, runBy. |
| `ea_create_resource_allocation` | `cf/resourceallocation/` | Alokácia osoby/roly na element. Rola, začiatok a koniec sú povinné, bez nich ju PCS odmietne. |
| `ea_create_maintenance_item` | `cf/maintenanceitem/` | Change/Defect/Issue/Task/Event/Decision/Document/Feature. |
| `ea_create_project_management_item` | `cf/projectmanagementitem/` | Effort/Risk/Metric. |

### DB toolset (vyžaduje `EA_DB_SERVER`; databáza = `EA_DB_DATABASE`, inak aktívny model)

Priame SQL operácie — pre veci ktoré OSLC API nepodporuje. Všetky tooly adresujú prvky cez
`el_`/`dg_`/`con_`/`pk_{GUID}`; staršie `do_{Diagram_ID}_{Object_ID}` ostáva podporované.

#### Čítanie

| Tool | Popis |
|------|-------|
| `ea_db_status` | Overí SQL spojenie a vráti verziu servera. |
| `ea_db_get_diagram_stats` | Počet objektov a liniek na diagrame podľa `dg_{GUID}`. |
| `ea_db_get_diagram_objects` | Pozície všetkých elementov na diagrame (`t_diagramobjects`) + vlastník (`parentGuid`, `parentType` — napr. lane, ktorá vlastní krok) a classifier (`classifierGuid`, `classifierName` — napr. rola, ktorú lane reprezentuje). |
| `ea_db_get_diagram_links` | Spojnice nakreslené na diagrame (`t_diagramlinks`) s Geometry/Style/Path/SeqNo. |
| `ea_db_get_element_connectors` | Všetky väzby prvkov so skutočným smerom, typom, stereotypom a SeqNo, s oboma koncami (násobnosť, rola, agregácia, navigovateľnosť) a smerom väzby z EA. Ľubovoľný počet prvkov (číta po dávkach). |
| `ea_db_get_element_features` | Atribúty, operácie a hodnoty enumerácií mnohých prvkov naraz: typ, classifier, násobnosť, dĺžka, predvolená hodnota, `AllowDuplicates`, tagy; operácie so stereotypom (napr. «PK»/«FK») a parametrami. Hodnoty sú surové, výklad dátového modelu je na volajúcom. |
| `ea_db_get_elements` | Fakty o prvkoch podľa GUID: typ, stereotyp, alias, balík, vlastník (`ParentID`), classifier, či vlastní diagram, dátum vytvorenia a zmeny, verzia, stav. OSLC nič z vlastníctva nevystavuje. S `includePackagePath` aj `packagePath`: cesta balíkov od koreňa modelu (`mr_`) po balík prvku. |
| `ea_db_get_package_changes` | Sonda zmien podstromu balíka: počty prvkov, balíkov, diagramov, väzieb a atribútov, `lastModified` a kontrolný súčet, ktorý zachytí aj zmazanie a zmenu väzby. S `since` aj zoznam prvkov zmenených po danom čase. |
| `ea_db_find_elements` | Hľadanie podľa balíkov / súrodeneckých balíkov (`siblingsOfPackage`) / podstromu balíka (`packageSubtree`) / typu / stereotypu / `nameLike`. Podstrom sa číta po stranách: `after` = `nextCursor` predchádzajúcej strany, poradie podľa `Object_ID`. `includePackagePath` ako pri `ea_db_get_elements`. |
| `ea_db_get_use_case_scenarios` | Čítanie scenárov use cases (`t_objectscenarios`) v poradí ako v EA: typ, poznámky a kroky v poradí (text, krok aktéra alebo systému, odbočky alternatív `extensions`, ostatné atribúty surovo). Prečíta presne to, čo zapíše `ea_db_set_use_case_scenarios`. |
| `ea_db_render_diagram` | Schematický obrázok (PNG alebo SVG) diagramu z geometrie v repozitári: rámce, dráhy, trasy väzieb a popisy tak, ako ich číta EA. Iba na čítanie. |

#### Zápis

| Tool | Popis |
|------|-------|
| `ea_db_create_model_root` | Vytvorí model root package priamo v DB (`t_package`, `Parent_ID=0`). OSLC API to neumožňuje. |
| `ea_db_set_diagram_geometry` | Umiestni / presunie / zoradí (z-order) / ofarbí prvky na diagrame **v jednej transakcii**. Chýbajúce prvky vloží s novým DUID (`placeMissing`). Na layout, ktorý si volajúci vypočítal sám. |
| `ea_db_move_diagram_objects` / `ea_db_move_diagram_object` | Presun (bulk v jednej transakcii) — cez `elementGuid` + `diagramGuid` alebo `do_…`. |
| `ea_db_style_diagram_objects` | Farba výplne/orámovania/písma (`#RRGGBB` → EA COLORREF). `ObjectStyle` sa zlúči, DUID prežije. Jedno čítanie + jeden zápis na celé volanie. |
| `ea_db_draw_diagram_links` | Nakreslí modelové väzby medzi prvkami na diagrame (bez presunu); prvkom bez DUID ho doplní. Už nakreslené spojnice nechá (ručné routovanie), `redraw=true` ich prepočíta. |
| `ea_db_set_element_properties` | **Profilový** stereotyp, ktorý EA naozaj naviaže (`t_object.Stereotype` + `t_xref` FQName — OSLC ho uloží len ako text, takže BPMN2.0/ArchiMate/EAREQ tvary sa nezobrazia), vlastník (`ParentID`) a classifier. |
| `ea_db_set_connector_properties` | Typ (napr. `Abstraction`), SubType (`Includes`/`Extends`/`Strong`), Name, profilový stereotyp (`BPMN2.0::SequenceFlow`) a násobnosť, rolu a agregáciu koncov väzieb. Výber: `connectorGuids`, `between` (dvojice koncov) alebo `amongElements` (+ `matchType`/`matchName`). |
| `ea_db_set_diagram_properties` | Typ diagramu a vnorenie pod prvok (composite child diagram — napr. BPMN diagram pod «BusinessProcess»); diagram sa presunie do balíka prvku. |
| `ea_db_set_use_case_scenarios` | Scenáre use case do záložky Scenarios (`t_objectscenarios`): Basic Path / Alternate / Exception s krokmi aktéra a systému. Nahradí existujúce. |

#### Pravidlá DB zápisov

Priamy SQL je najcitlivejšia časť servera, preto nové zápisové tooly (`ea_db_set_*`, `ea_db_draw_diagram_links`,
presun/štýl cez GUID) idú cez jednu vrstvu (`src/db-writes.ts`), ktorá ich vynucuje — nie každý tool zvlášť:

- **Whitelist tabuliek:** `t_object`, `t_xref`, `t_connector`, `t_diagram`, `t_diagramobjects`, `t_diagramlinks`,
  `t_objectscenarios`. Príkaz do inej tabuľky sa odmietne skôr, než odíde do databázy.
- **Len parametrizované príkazy** z pevných šablón — hodnota sa nikdy nevkladá do textu SQL. Žiadny voľný SQL.
- **Jedno volanie = jedna transakcia** (`SET XACT_ABORT ON`, `BEGIN`/`COMMIT`). Výnimka: vstup nad limit SQL Servera
  (2100 parametrov) sa delí na dávky na hraniciach položiek, každá dávka je vlastná transakcia — výsledok to hlási (`transactions`).
- Výsledok hovorí po položkách, čo sa zapísalo a čo nie (neexistujúci prvok zmení 0 riadkov, nezhodí transakciu).
- Staršie tooly (`ea_db_create_model_root` → `t_package`, `auto_layout_diagram` write-back) píšu vlastnými príkazmi.

### Rules toolset — znalostná báza

Znalostná báza **nie je v obraze** — žije v Neo4j ako navigovateľný graf. Dôvod je konkrétny:
ploché pole pravidiel znamená, že agent musí prečítať všetky, aby našiel tie tri, ktoré
platia pre krok, na ktorom stojí. Graf mu dá práve ten krok.

#### Tri vetvy — a prečo

```
(:EaMcpRoot {key:"ea_mcp"})                     ← JEDEN hlavný uzol
   ├─[:HAS_PLATFORM]→    (:EaMcpPlatform)       čo tento PCS akceptuje
   │     ├─HAS_ELEMENT_TYPE→   (:EaMcpElementType)     81
   │     ├─HAS_CONNECTOR_TYPE→ (:EaMcpConnectorType)   23
   │     ├─HAS_DIAGRAM_TYPE→   (:EaMcpDiagramType)     15
   │     └─DEFINES→            (:EaMcpRule)     PCS-CONN-001, PCS-DIAG-001
   │
   ├─[:HAS_LAYOUT]→      (:EaMcpLayoutPack)     ako sa kreslí
   │     ├─HAS_LAYOUT_PROFILE→ (:EaMcpLayoutProfile)   6
   │     └─DEFINES→            (:EaMcpRule)     LAYOUT_*, LAYOUT_ENGINE_POLICY
   │
   └─[:HAS_METHODOLOGY]→ (:EaMcpMethodology)    0..N, odstrániteľné
         ├─HAS_WORKFLOW→ (:EaMcpWorkflow)─HAS_STEP→(:EaMcpStep)─NEXT→(:EaMcpStep)
         │                                         ├─GOVERNED_BY→   (:EaMcpRule)
         │                                         ├─USES_ELEMENT→  (:EaMcpElementType)
         │                                         ├─USES_CONNECTOR→(:EaMcpConnectorType)
         │                                         ├─PRODUCES→      (:EaMcpDiagramType)
         │                                         └─LAYOUT_PROFILE→(:EaMcpLayoutProfile)
         ├─HAS_LAYER→    (:EaMcpLayer)
         └─DEFINES→      (:EaMcpRule)
```

Rozdelenie nie je kozmetické. **Platforma a layout sú produktové znalosti** — platia bez
ohľadu na to, kto na tom serveri modeluje, a publikujú sa. **Metodika je duševné vlastníctvo**
a býva klasifikovaná. Kým všetko viselo na jednom metodickom uzle, odstrihnutie metodiky
odstrihlo aj katalóg typov a celý layout — server by sa zverejnil bez akýchkoľvek znalostí.

Krok metodiky **odkazuje** na typy z platformy a na profil z layoutu, nedeklaruje si ich.
Druhá metodika teda ten istý katalóg zdieľa namiesto toho, aby ho opakovala.

#### Zdrojové dáta

```
rules-seed/
  platform/      platform.json + rules.json      generované zo shapes — PUBLIKOVATEĽNÉ
  layout/        layout.json   + rules.json      naše — PUBLIKOVATEĽNÉ
  assistant/     assistant.json + rules.json     prompty asistenta, texty servera — PUBLIKOVATEĽNÉ
  methodology/
    example/     methodology.json + rules.json   vzor — PUBLIKOVATEĽNÝ
    archimate/   methodology.json + rules.json   ArchiMate 3.1 (otvorený štandard) — PUBLIKOVATEĽNÝ
    togaf/       methodology.json + rules.json   TOGAF 10 ADM, aplikovaný s ArchiMate — PUBLIKOVATEĽNÝ
    c4/          methodology.json + rules.json   model C4 — PUBLIKOVATEĽNÝ
    <vlastná>/   …                               gitignorované
```

Metodiky sa **objavujú**, nevymenúvajú — načíta sa každý podadresár. Vlastná metodika teda
nepotrebuje zmenu kódu a `.gitignore` ju drží mimo repozitára. Skopíruj `example/`, premenuj
ho a napíš vlastné kroky a pravidlá; `.dockerignore` ju rovnako nepustí do obrazu.

```bash
docker compose up -d neo4j          # Neo4j browser: http://localhost:7474
npm run build

node scripts/sync-catalog.mjs       # katalóg typov zo shapes, ktoré PCS publikuje
node scripts/seed-kb.mjs            # všetko, čo je prítomné
node scripts/seed-kb.mjs --no-methodology   # tvar na zverejnenie
node scripts/seed-kb.mjs --only example --verify
```

`sync-catalog.mjs` číta povolené hodnoty priamo z `rs/cfresource/`. Je zámerne konzervatívny:
**pridáva a opravuje, nikdy nemaže** — kurátorované poznámky píše človek. A odmietne prepísať
katalóg, keď shape vráti prázdno, aby výpadok siete nevymazal obsah.

#### Tooly

| Tool | Popis |
|------|-------|
| `ea_rules_guidance` | **Volať PRED tvorbou čohokoľvek.** Bez argumentu vráti mapu — metodiky, workflow, názvy krokov. S frázou vráti *jeden krok*: jeho cieľ, pravidlá, povolené typy elementov a konektorov, typ diagramu, layout profil a kľúč nasledujúceho kroku. |
| `ea_rules_list` | Vypíše pravidlá, voliteľne podľa kategórie. |
| `ea_rules_get` | Vráti jedno pravidlo vrátane celého `rule_data`. |
| `ea_rules_upsert` | Vytvorí alebo prepíše pravidlo. Platí bez reštartu servera. |
| `ea_rules_delete` | Odstráni pravidlo. |

**Progresívne odkrývanie je zmysel celej veci.** Ani jedno volanie nevráti celý graf:

```
ea_rules_guidance()                          → názvy krokov + princípy, žiadne telá
ea_rules_guidance("aplikacna architektura")  → jeden krok: pravidlá, typy, diagram,
                                               layout profil, nextStep
```

Frázy sa párujú normalizovane a cez `aliases`, takže slovenské zadanie trafí anglický kľúč
kroku (`"potrebujem datovy model"` → `data_model`). Keď nič nesedí, vráti `didYouMean`.

Bez metodiky server **beží ďalej**: platforma a layout platia, a `ea_rules_guidance` to
povie namiesto toho, aby zlyhal.

#### Invarianty, ktoré sa oplatí kontrolovať

```cypher
MATCH (n) WHERE NOT (n)--() RETURN n          // musí vrátiť 0 riadkov
MATCH (root:EaMcpRoot {key:'ea_mcp'}) MATCH (n) WHERE n <> root
WITH root, n, EXISTS { MATCH (root)-[*1..4]-(n) } AS ok
RETURN ok, count(*)                            // musí byť len TRUE
```

Namespace `EaMcp*` na každom uzle je produkčná nutnosť: graf zdieľa databázu s inými
znalostnými bázami, a bez prefixu by `MATCH (r:Rule)` natiahol cudzie pravidlá do nášho
layout engine-u a unikátny constraint na `rule_code` by sa zrazil s ich dátami.

Backend sa volí konfiguráciou: `EA_RULES_NEO4J_URI` (preferované) → `EA_RULES_MONGO_URI`
→ `EA_RULES_PATH` (priečinok JSON súborov) → vstavané defaulty.

### Layout toolset

| Tool | Popis |
|------|-------|
| `auto_layout_diagram` | Rozloží diagram — rozpozná typ artefaktu, vnorí prvky do rámcov, ktoré ich obsahujú, dokreslí chýbajúce spojnice a vráti čitateľnostný scorecard. `membership` (`{kontajner: [prvky]}`) povie, čo patrí do ktorého rámca/dráhy, keď to model nevie (BPMN krok ↔ lane); `containerOrder` určí poradie dráh zľava doprava. Pozri [Auto Layout](#auto-layout). |
| `analyze_diagram` | Rozpozná typ artefaktu a algoritmus bez zápisu — na overenie odhadu vopred. |
| `cache_stats` | Štatistiky layout cache. |
| `invalidate_cache` | Invaliduje uloženú layout pozíciu pre konkrétny diagram. |

### Raw toolset (vypnutý štandardne)

| Tool | Popis |
|------|-------|
| `ea_query_resources` | OSLC query s plnou kontrolou nad where/select/prefix. |
| `ea_get_resource` | Raw GET na ľubovoľný OSLC resource path. |
| `ea_create_resource` | Raw POST na creation factory s vlastným RDF telom. |
| `ea_update_resource` | Raw POST na `pu/resource/` update endpoint. |
| `ea_delete_resource` | DELETE na ľubovoľný resource. Nevratné. Väzbu PCS cez OSLC zmazať nevie (HTTP 400), nástroj vtedy vráti chybu. |
| `ea_raw_request` | Úplne vlastný HTTP request. Posledná možnosť. |

---

## Auto Layout

`auto_layout_diagram` rieši dve odlišné triedy diagramov odlišne — nie je to jeden
univerzálny algoritmus.

### Prečo nie natívny EA layout

EA má vlastný layout algoritmus (`Project.LayoutDiagramEx`), ale je dostupný **iba**
cez COM Automation Interface — vyžaduje bežiacu, licencovanú EA na Windows s
interaktívnou desktopovou reláciou. OSLC (PCS REST API) žiadny layout endpoint
nevystavuje (overené: `/oslc/am/ext/layout/` vráti rovnaké 405 ako úplne vymyslená
cesta — generická odpoveď routera, nie dôkaz endpointu) a `t_diagramobjects` /
`t_diagramlinks` sú čisté úložisko súradníc, nič v schéme layout nevypočíta.
Server je nasadzovaný na Linux/Docker, kde COM automatizácia neexistuje — vlastný
výpočet je preto jediná prenositeľná cesta.

### Rozpoznanie typu artefaktu

EA diagram type (`t_diagram.Diagram_Type`) sám nestačí — v referenčnom modeli
nemá **ani jeden** diagram vyplnený `Stereotype`, a napríklad požiadavkové diagramy sú
typované ako `Custom`. Detekcia preto číta **zloženie elementov**:

| Profil | Signál | Layout |
|---|---|---|
| `business_process` | `ActivityPartition` (lane) alebo BPMN stereotypy | Pool → lane → uzly, lanes vedľa seba rovnakej výšky |
| `use_case` | `Actor` + `UseCase` | Systémový rám s vnorenými use-casmi |
| `requirement` | väčšina prvkov `Requirement` | Tematické skupiny (Boundary) |
| `archimate` | ArchiMate stereotyp/typ | Riadky po vrstvách podľa metodiky (200×70, gap 15) — **nie** kontajnerový engine |
| `generic` | nič z vyššie | Ploché engine-y (`dagre`/`d3-force`/`planar`/`sequence`) — pôvodné správanie, nulové riziko regresie |

Kontajnerový engine (nižšie) sa spustí pre **akýkoľvek** diagram s kontajnerovými
prvkami (`Boundary`, `Package`, `ActivityPartition`, `Component`, `Node`,
`ExecutionEnvironment`, `Device`) a signálom, čo do nich patrí — nielen pre
rozpoznané profily. `diagramType` argument alebo `artifactProfile` prebijú detekciu.

### Kontajnerový engine (ELK)

Pre profily s vnorením beží [elkjs](https://github.com/kieler/elkjs) — jediná
knižnica, ktorá natívne rieši compound (vnorené) grafy aj swimlanes jedným
mechanizmom. Vnorenie sa odvodí dvoma spôsobmi, v tomto poradí:

1. **Z geometrie** — ak sa na diagrame nachádzajú `Boundary`/`Package`/
   `ActivityPartition` s existujúcimi rozmermi, prvok vnútri jeho obdĺžnika je jeho
   dieťaťom (autorov zámer, rešpektovaný). Pri `Component`/`Node` sa geometria
   **nečíta** — veľký komponent prekrývajúci malý nič neznačí (rozdiel medzi tým,
   že rámec niečo *obsahuje*, a tým, že komponent niečo *volá*).
2. **Z modelového vzťahu** — `Aggregation`/`Composition` z kontajnera na prvok
   znamená členstvo. `Dependency`/`Association`/`ControlFlow` nikdy — volanie nie
   je vlastníctvo.

Zápis: `Sequence` (z-order) kontajnera je vyšší než jeho detí (EA kreslí vyššiu
hodnotu vzadu), transakčne cez `ea_db_move_diagram_objects`.

### Sadzba textu

Rozmer boxu sa počíta z dĺžky popisu (nie z konštanty), s cieľovým pomerom strán
naležato — okrem tvarov, ktoré EA kreslí ako glyfy s popiskom mimo tvaru (`Event`,
`Decision`, `Actor`), tie zostávajú fixné. `preserveElementSizes: false` vynúti
prepočet aj na prvkoch, ktoré už rozmer majú.

### Spojnice

Diagram postavený cez OSLC nemá nakreslené spojnice — EA ich vytvorí len keď
človek prepojené prvky potiahne na plátno rukou. `auto_layout_diagram` ich
dokreslí do `t_diagramlinks`: zvolí stranu boxu, ktorou čiara vychádza (`EDGE=`,
podľa smeru k cieľu), a keď to ELK vypočítal, aj lomové body (`Path`) obchádzajúce
prekážky. Existujúce, ručne trasované spojnice sa nikdy neprepíšu.

### Ochrana proti prekryvu

`overlappingPairs` je **tvrdý invariant**, nie preferencia — dva prekryté prvky robia
diagram nesprávnym, nie len neusporiadaným. Preto sa kontroluje **pred zápisom**:

```
vypocitaj layout (ELK, rozstup = gap z pravidla)
  └─ skóruj prekryv listov (kontajnery vylúčené — rám okolo členov je správne vnorenie)
       └─ prekryv > 0 ?  → prepočítaj s rozstupom ×1.5, ×2, ×2.5
            └─ až potom zapíš do EA
```

Prepočítava sa **celý layout**, nezráža sa to odstrčením boxov — odstrčiť dieťa nabok
ho vie vystrčiť z jeho kontajnera, čo je horšia chyba než tá pôvodná. Rebrík končí na
2,5× : ak sa prekryv nestratil ani tam, nešlo o rozstup a väčšie číslo to nenájde.

Výsledok je v odpovedi ako `overlapGuard` a **premietne sa do `status`**:

| Situácia | `status` |
|---|---|
| čisté na prvý pokus | `Layout applied via DB` |
| vyriešené rozšírením | `… (overlap cleared by widening spacing to 68 on attempt 2)` |
| stále prekryv | `… — WARNING: 3 overlapping element pair(s) remain after 4 spacing attempt(s).` |

Predtým sa `overlappingPairs` len spočítal *po* zápise a vrátil v scorecarde — zlý
diagram sa do EA zapísal a nikto to nemusel zbadať.

### Layout pravidlá v znalostnej báze

Čísla layoutu (`rule_category: "layout"`, jeden dokument na profil) žijú v Neo4j spolu
s metodikou — `rules-seed/layout.json`. Editácia platí od ďalšieho behu, bez redeploya.

Pozor na rozdiel dvoch konzumentov:

| | Číselné layout pravidlá | Prozaické pravidlá |
|---|---|---|
| Číta | **kód** cez `getLayoutRules()` | **agent** cez `ea_rules_guidance` |
| Kategória | `layout` | `architecture`, `principles`, `connectors`, … |
| Prečo | layout musí byť deterministický — nesmie závisieť na tom, či si agent niečo prečítal | agent má modelovať podľa metodiky |

Ladiace polia: `sizes` (na EA typ), `padding`, `gap`, `margin`, `zOrder`,
`textSizing` (z čoho sa počíta veľkosť boxu podľa dĺžky popisu) a `blockAspectRatio`
(cieľový pomer strán bloku súrodencov). Bez pravidla sa použijú vstavané defaulty
z `src/rules/layout-defaults.ts`, odmerané z referenčného modelu.

### Scorecard

Výstup obsahuje `scorecard` — meria to, čo sa reálne zapísalo, nie ideálnu
predstavu:

| Pole | Typ | Význam |
|---|---|---|
| `overlappingPairs` | tvrdé | Musí byť 0. Listy prekrývajúce sa bez vzťahu rodič/dieťa. |
| `aspectRatio` | mäkké | Pomer strán celej kresby. Blízko 1–2 = strana, nie pásik. |
| `gapVariance` | mäkké | Rovnomernosť rozostupov medzi súrodencami. 0 = ideálne. |
| `linesThroughBoxes` | mäkké | Rovné spojnice prechádzajúce cez box, ktorého sa netýkajú. |

### Parametre `auto_layout_diagram`

| Parameter | Popis |
|-----------|-------|
| `diagramIdentifier` | `dg_{GUID}` diagramu |
| `algorithm` | `auto` (default) alebo explicitne: `dagre`, `d3-force`, `planar`, `sequence` |
| `diagramType` | Hint pre detekciu profilu — napr. `sequence`, `class`, `archimate`, `erd`, `bpmn` |
| `artifactProfile` | `auto` (default) alebo vynútený profil: `requirement`, `use_case`, `actor_catalog`, `business_process`, `archimate`, `generic` |
| `direction` | Override smeru: `TB`, `LR`, `BT`, `RL` |
| `nodeSpacing` | Medzera medzi uzlami v pixeloch |
| `preserveElementSizes` | Zachovaj existujúce rozmery (default `true`) |
| `respectExistingContainers` | Vnor prvky do kontajnerov, ktoré ich obsahujú (default `true`) |
| `routeConnectors` | Dokresli chýbajúce spojnice (default `true`, vyžaduje `db` toolset) |
| `forceRecompute` | Ignoruj cache a prepočítaj |

### Testy layoutu

```bash
npm test
```

189 testov — algorithm selector, jednotlivé engine-y, odvodenie vnorenia, ELK
kontajnerový layout, sadzba textu, scorecard.

---

## Workflow pre agenta

### Typické poradie pri budovaní modelu

```
1. ea_status                    → over konfiguráciu
2. ea_find_model_roots          → získaj mr_{GUID} cieľového modelu
3. ea_create_package            → vytvor root package (parent: mr_...)
4. ea_create_package            → vytvor sub-packages (parent: pk_...)
5. ea_create_element            → vytvor elementy v packages (parent: pk_...)
6. ea_create_connector          → prepoj elementy väzbami
7. ea_create_attribute          → pridaj atribúty na Class elementy
8. ea_create_operation          → pridaj operácie/metódy
9. ea_get_element_operations    → získaj op_{GUID}
10. ea_create_operation_parameter → pridaj parametre na operácie
11. ea_create_tagged_value      → pridaj custom metadata
12. ea_create_diagram           → vytvor diagram (parent: pk_...)
13. ea_add_elements_to_diagram  → umiestni elementy na diagram
14. auto_layout_diagram         → rozlož elementy (diagramType hint odporučiť)
```

### Načítanie existujúceho modelu

```
ea_find_model_roots         → mr_{GUID} modelu
ea_list_packages            → packages v modeli
ea_list_elements            → elementy v package
ea_get_linked_resources     → väzby elementu
ea_get_element_attributes   → atribúty elementu
ea_get_element_operations   → operácie elementu
ea_get_tagged_values        → custom metadata
```

### Identifikátory zdrojov

| Prefix | Typ |
|--------|-----|
| `mr_{GUID}` | Model root |
| `pk_{GUID}` | Package |
| `el_{GUID}` | Element |
| `dg_{GUID}` | Diagram |
| `do_{GUID}` | Diagram object (pozícia elementu na diagrame) |
| `at_{GUID}` | Attribute |
| `op_{GUID}` | Operation |
| `pr_{GUID}` | Operation parameter |
| `tv_{GUID}` | Tagged value |
| `ra_{GUID}` | Resource allocation |
| `ef_{GUID}` | Effort (PM item) |

---

## OSLC API poznámky

### Token placement — kritické

| HTTP metóda | Token umiestnenie |
|-------------|-------------------|
| GET, DELETE | **URL query string ako PRVÝ parameter**: `?useridentifier=%7BGUID%7D` |
| POST (create) | **V RDF tele**: `<ss:useridentifier>{GUID}</ss:useridentifier>` |

Ak token nie je prvý query parameter pri GET, server vracia HTTP 401.

### RDF root elementy pre creation factories

| Endpoint | Root element |
|----------|-------------|
| `cf/resource/` | `<oslc_am:Resource>` |
| `cf/resourcelink/` | `<oslc_am:Resource>` s `<ss:Association .../>` |
| `cf/diagramobject/` | `<ss:diagramobject>` s `<ss:objectidentifier>` |
| `cf/taggedvalue/` | `<ss:taggedvalue>` |
| `cf/attribute/` | `<ss:attribute>` |
| `cf/operation/` | `<ss:operation>` |
| `cf/operationparameter/` | `<ss:parameter>` + `<ss:operationidentifier>` (nie `resourceidentifier`!) |
| `cf/resourceallocation/` | `<ss:resourceallocation>` |
| `cf/projectmanagementitem/` | `<ss:effort>` |
| `cf/maintenanceitem/` | `<ss:issue>`, `<ss:defect>`, `<ss:task>`, ... (lowercase itemType) |
| `cf/test/` | `<ss:test>` + povinné: `dcterms:type`, `classtype`, `status`, `lastrun`, `runby` |
| `cf/discussion/` | `<ss:discussion>` + povinné: `creator`, `status`, `priority` |
| `cf/reply/` | `<ss:reply>` |

### Sub-resource read endpointy

`GET /{model}/oslc/am/{typ}/{identifier}/`

Dostupné typy: `attributes`, `operations`, `taggedvalues`, `tests`, `discussions`, `resourceallocations`, `linkedresources`, `nestedresources`, `changes`, `defects`, `issues`, `tasks`, `events`, `decisions`, `documents`, `features`, `efforts`, `risks`, `metrics`

---

## Použité verzie

Overené s PCS `6.1.165.3040` a `6.1.168.3080`:

| Balíček | Verzia |
|---------|--------|
| `@modelcontextprotocol/sdk` | `1.27.1` |
| `typescript` | `5.9.3` |
| `zod` | `4.3.6` |
| `dotenv` | `17.3.1` |
| `elkjs` | `0.12.0` |
| `neo4j-driver` | `6.2.0` |
| `pino` | `10.3.1` |
| `pino-pretty` | `13.1.3` |

---

## Kontext projektu

Tento softvér vyvinula spoločnosť **Asseco Central Europe, a.s.** v rámci projektu
**InnovAIte Slovakia** (výzva 09I02-03-V2 Transformačné a inovačné konzorciá),
pracovný balík WP6 „Automating Software Development with AI: Enhancing Efficiency“,
úloha T6.2 „Effective software architecture design“, ako súčasť výstupu
D6.2 „Software tools for producing and modifying software models“.

Financované Európskou úniou – NextGenerationEU prostredníctvom Plánu obnovy a odolnosti
Slovenskej republiky.

Ukážkové zadanie pre agenta (fiktívny systém rezervácie zasadačiek) je v
[docs/zadanie-rezervacie.md](docs/zadanie-rezervacie.md).

## Licencia

Zverejnené pod Public License to Sparx EA OSLC MCP Server, verzia 1.0, od Asseco Central Europe a.s.
Bezplatne na vedecké a výskumné účely. Komerčné použitie pôvodného diela vyžaduje samostatnú licenčnú
zmluvu (kontakt: sales@asseco-ce.com); skutočne odvodené dielo možno použiť komerčne za podmienok
článku 6. Plné znenie: [LICENSE.md](LICENSE.md).

Komponenty tretích strán a ich licencie: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Ochranné známky
Sparx Systems a priamy prístup k databáze: [viď vyššie](#sparx-systems-ochranné-známky-a-priamy-prístup-k-databáze).
