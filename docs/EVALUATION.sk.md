# Overenie

> 🇬🇧 English version: [EVALUATION.md](EVALUATION.md)

Čo sa testovalo, ako a s akým výsledkom. Jednotkové testy ukazujú, že časti servera robia, čo
majú. Neukážu však, že agent so serverom vytvorí v skutočnom repozitári Enterprise Architect
správny a čitateľný model. Na to treba behy naživo, preto tento dokument zaznamenáva oboje.

## Obsah

- [Metóda](#metóda)
- [Testovacie prostredie](#testovacie-prostredie)
- [S1 — Každý typ diagramu, každý tool](#s1--každý-typ-diagramu-každý-tool)
- [S2 — Integrácia s klientskou aplikáciou](#s2--integrácia-s-klientskou-aplikáciou)
- [S3 — Kvalita layoutu](#s3--kvalita-layoutu)
- [S4 — Metodická znalostná báza](#s4--metodická-znalostná-báza)
- [S5 — Viac používateľov na jednom serveri](#s5--viac-používateľov-na-jednom-serveri)
- [P1 — Od zadania k modelu cez asistenta](#p1--od-zadania-k-modelu-cez-asistenta)
- [P2 — So znalostnou bázou metodiky a bez nej](#p2--so-znalostnou-bázou-metodiky-a-bez-nej)
- [Jednotkové testy](#jednotkové-testy)
- [Známe obmedzenia](#známe-obmedzenia)
- [Plánované scenáre](#plánované-scenáre)

---

## Metóda

Každý výsledok nižšie je jedného z troch druhov a tabuľky uvádzajú ktorého:

| Druh | Čo znamená |
|---|---|
| **unit** | Automatický test, beží v CI bez databázy aj bez PCS (`npm test`). |
| **naživo** | Zmerané proti bežiacemu Pro Cloud Serveru a jeho SQL Server repozitáru cez MCP tooly — návratová hodnota *aj* riadky, ktoré volanie zanechalo v databáze. |
| **vizuálne** | Modelár otvoril výsledok v klientovi Enterprise Architect a potvrdil, že vyzerá správne. Diagram so správnymi riadkami sa môže stále zobraziť zle (chýbajúci profilový tvar, čiara pripojená k inému boxu), preto je to samostatná kontrola, nie formalita. |

Chyba nájdená naživo sa opraví, pokryje jednotkovým testom tam, kde sa správanie dá zopakovať bez
servera, a potom sa znova overí naživo. „Overené" v tomto dokumente vždy znamená zmerané, nie
odvodené z kódu.

## Testovacie prostredie

| | |
|---|---|
| Pro Cloud Server | 6.1.165.3040 a 6.1.168.3080, licencia Enterprise, OSLC zapnuté |
| Repozitár | Microsoft SQL Server |
| MDG technológie v modeli | ArchiMate 3, BPMN 2.0, SysML 1.4, GML a vstavané profily EA pre požiadavky a StrategyMap |
| Beh servera | Bun v Debian obraze z `Dockerfile`, pri vývoji Node 22 |
| Znalostná báza | Neo4j 5.26 (lokálne cez `docker compose`) |
| Asistent (P1, P2) | `assistant/` s veľkým všeobecným LLM za bránou kompatibilnou s OpenAI (LiteLLM) |
| Testovacie dáta | Samostatný testovací root v zdieľanom referenčnom modeli; jeden balík na scenár. Produkčný obsah sa nemenil. |

---

## S1 — Každý typ diagramu, každý tool

**Cieľ.** Zavolať každý tool proti živému serveru a postaviť jeden diagram každého typu, aby žiadny
tool nebol vydaný s tým, že ho doteraz volal len jeho jednotkový test.

**Príprava.** Jeden koreňový balík so 16 podbalíkmi, v každom jeden diagram: všetkých 15 typov
diagramov, ktoré OSLC prijíma, plus vrstvový pohľad ArchiMate.

| # | Typ diagramu | Obsah | # | Typ diagramu | Obsah |
|---|---|---|---|---|---|
| 01 | Logical (class) | dátový model, 5 prvkov | 09 | Analysis | BPMN proces s poolom a dráhami, vnorený pod prvkom procesu |
| 02 | Object | inštancie, 3 | 10 | Sequence | 4 lifeline |
| 03 | Component | aplikačná architektúra, 5 | 11 | Collaboration | komunikácia, 3 |
| 04 | Deployment | 3 | 12 | InteractionOverview | 5 |
| 05 | Package | vnorenie balíkov a závislosti | 13 | Statechart | životný cyklus, 6 stavov |
| 06 | CompositeStructure | 1 štruktúra časť–celok | 14 | Timing | 2 |
| 07 | Use Case | 8 aktérov a prípadov použitia | 15 | Custom | požiadavky, 3 |
| 08 | Activity | 11 akcií a tokov | 16 | Logical | vrstvový pohľad ArchiMate, 5 prvkov |

Prvky dostali atribúty, operácie a parametre, tagged values, testy, diskusie a odpovede, alokácie
zdrojov, položky údržby a projektového riadenia; každý diagram bol rozložený cez
`auto_layout_diagram`.

**Výsledok.** Všetky tooly boli úspešne zavolané proti živému serveru a každý diagram bol
vizuálne potvrdený. Beh našiel **18 chýb (F1–F18), ktoré jednotkové testy nezachytili**; všetky
boli opravené a znova overené naživo. Posledné kolo:

| Chyba nájdená naživo | Oprava | Overené |
|---|---|---|
| Vytvorenie diskusie alebo odpovede vrátilo HTTP 400 | Autor ide do `dcterms:creator` ako `foaf:Person`, nie do `ss:creator` | naživo |
| Balík, ktorý geometricky ležal v inom, sa do neho vnoril, hoci ich spájal len import / merge / access / use | Tieto väzby už neznamenajú vnorenie | naživo, vizuálne |
| Zapisovacie tooly po reštarte servera padali s „Missing useridentifier token", kým sa nezavolal `ea_login` | Zapisovacie tooly sa prihlásia samé (`ensureToken`) | naživo (odpoveď bez `ea_login` → 201) |
| Zoznamy obsahovali riadok samotnej kolekcie; alokácie zdrojov sa strácali pri odstraňovaní duplicít | Riadok kolekcie sa vynechá; alokácie majú zložený identifikátor; tagged values, alokácie, testy, zmeny a riziká nesú svoje skalárne `fields` (`value`, `role` …) | naživo |
| `ea_build_webea_link` nevrátil nič, keď model nebol publikovaný vo WebEA | Teraz vráti `reason` | naživo |
| Prázdny kontajner si po zrušení vnorenia ponechal starý rám | Plochá aj ELK cesta ho odstránia | naživo, vizuálne |
| Hľadanie kroku v znalostnej báze zlyhalo na diakritike („funkčné požiadavky") | Obe strany sa normalizujú | naživo |
| Prvky jedného typu v hierarchii rodič–potomok (požiadavka → podpožiadavky) sa umiestnili ako nesúvisiace | Hierarchia sa použije ako neviditeľná hrana pre umiestnenie | naživo, vizuálne |

## S2 — Integrácia s klientskou aplikáciou

**Cieľ.** Overiť server ako back end pre aplikáciu, ktorá ho volá za svojich používateľov
a generuje celé diagramy: BPMN procesy s poolmi a dráhami, prípady použitia so scenármi a prvky
s profilovými stereotypmi MDG. Toto je prípad, ktorý desktopový doplnok obslúžiť nevie, a ten,
kvôli ktorému vznikol toolset priameho SQL.

**Príprava.** Jeden testovací balík s BPMN diagramom procesu vnoreným pod prvkom procesu
a prehľadom prípadov použitia v podbalíku. 16 kontrol, každá overená v databáze a potom vizuálne.

| Kontrola | Výsledok | Zistenie |
|---|---|---|
| Profilový stereotyp (`BPMN2.0::…`, `EAREQ::…`) nastavený pri vytvorení cez OSLC | ❌ | OSLC ho prijme (201), ale uloží kvalifikované meno ako obyčajný text; väzba na MDG nevznikne, takže EA nakreslí UML box s popisom namiesto profilového tvaru. |
| To isté cez `ea_db_set_element_properties` | ✅ | 14 zmien v jednej transakcii; EA kreslí skutočné tvary BPMN / EAREQ. |
| Prvok vytvorený pod prvkom (rodič `el_…`) | ✅ | Uzly pod procesom, dráhy pod poolom. `ProvidedInterface`, `RequiredInterface` a `Port` sa **musia** vytvoriť pod prvkom — pod balíkom PCS vráti 400. |
| Typ diagramu nastavený pri vytvorení | ✅ | `Analysis` a `Use Case` zostali podľa požiadavky. |
| Diagram vnorený pod prvkom | ✅ | Cez `ea_db_set_diagram_properties`. |
| `ea_create_connector` vráti vlastný `con_{GUID}` väzby | ✅ | Rozlíšené aj dve väzby z jednej brány. Samotné OSLC vracia URL zdrojového prvku. |
| Typy väzieb, ktoré PCS nevytvorí (`SequenceFlow`, `trace`, `include`, `extend`) | ✅ | Vytvorené ako podporovaný typ a v jednej transakcii pretypované; EA zobrazí «include», «extend», «trace». |
| Každý umiestnený objekt má DUID | ✅ | Potrebné, aby sa čiary pripojili k správnemu tvaru. |
| Dráhy z explicitného `membership` a `containerOrder` | ✅ po oprave | Kroky v správnych dráhach, dráhy v zadanom poradí, tok zhora nadol cez dráhy, 6 čiar, 0 prekryvov. **Chyba:** pool bol o ~240 px vyšší než jeho dráhy → opravené, test pridaný, znova overené: pool obopína dráhy s odstupom presne 20 px. |
| Farby a umiestnenie prvku z iného balíka | ✅ | DUID zachovaný, prvok vložený. |
| `ea_db_draw_diagram_links` | ✅ | 4 čiary pripojené k správnym tvarom; druhý beh pridá 0 čiar a otvorí 0 transakcií. |
| Scenáre prípadov použitia | ✅ | Záložka *Scenarios* ukáže základný a alternatívny scenár s krokmi. |
| Ostatné kontroly čítania, presunu a štýlu (4) | ✅ | |

Vizuálne potvrdené modelárom: profilové tvary (BPMN, EAREQ, rola StrategyMap), väzby
«SequenceFlow» / «trace» / «include» / «extend», záložka scenárov, farby udalostí a pool okolo
dráh.

## S3 — Kvalita layoutu

**Cieľ.** Ukázať, že layout sa meria, nie odhaduje pohľadom. Každý beh vráti scorecard vypočítaný
z rozmerov, ktoré sa naozaj zapísali (pozri [Scorecard](../README.sk.md#scorecard)).

| Diagram | Predtým | Potom | Druh |
|---|---|---|---|
| Pohľad ArchiMate (engine rows) | Silový layout dal prvky jednej vrstvy do štyroch výšok | Jeden riadok na vrstvu, všetky prvky 200×70, rám okolo skupiny, **0 prekryvov** | naživo, vizuálne |
| Pohľad ArchiMate, väzba medzi nesusednými prvkami jednej vrstvy | Kreslená cez suseda: `linesThroughBoxes` = 2 | Vedená kanálom pod riadkom (ohyby 8 px od seba): **`linesThroughBoxes` = 0** | naživo, vizuálne |
| Sekvenčný diagram | Lifeline v ľubovoľnom poradí | Lifeline v poradí prvej správy (boundary x = 30, control 270, entity 510) | naživo, vizuálne |
| Biznis proces s dráhami | Krok 1 umiestnený pod krokom 3 | Kroky zoradené podľa toku cez všetky dráhy (x = 75 → 175 → 275 → 361 → 461), dráhy rovnako vysoké | naživo, vizuálne |
| Pool s dráhami | Pool o ~240 px vyšší než jeho dráhy | Pool obopína dráhy, odstup 20 px | naživo, vizuálne |
| Katalóg bez väzieb (obrazovky, testy) | Jeden pás, **pomer strán 15,5** | Zalomený blok 2×2, **pomer strán 1,86** | naživo, vizuálne |
| Package diagram | OSLC nehlási na diagrame žiadne balíky, takže sa nič nerozložilo | Vnorenie hĺbky 1, závislosť nakreslená | naživo, vizuálne |

Tvrdé kritérium `overlappingPairs` sa vynucuje, nielen hlási: layout s prekryvom sa prepočíta so
širším rozostupom (1,5×, 2×, 2,5×) skôr, než sa čokoľvek zapíše. V behoch zaznamenaných vyššie
bolo **0**.

## S4 — Metodická znalostná báza

| Kontrola | Predtým | Potom | Druh |
|---|---|---|---|
| Krok verejnej metodiky ArchiMate vráti len svoje pravidlá | 17 pravidiel vrátane pravidiel internej metodiky | 11 pravidiel, žiadne z inej metodiky | naživo |
| Odstránenie metodiky nič nezanechá | Pravidlá krokov ostali ako siroty | 38 pravidiel, **0 sirôt**; pravidlo inej metodiky zostane | naživo |
| Dve metodiky s rovnakým kľúčom kroku | Druhý seed potichu prepísal krok prvej | Seeder odmietne s chybou, ktorá uvedie obe | unit, naživo |
| Agent sa pýta po slovensky, kľúče sú anglické | „potrebujem datovy model" nenašlo nič | Dostane sa na `data_model`; diakritika a výplňové slová sa ignorujú | naživo |
| Vetva platformy nenesie obsah metodiky | Názvy typov a stereotypy jednej organizácie v platforme | Platforma drží len to, čo PCS prijíma (80 typov prvkov, generované z OSLC resource shape) | naživo |
| Zmena layout pravidla sa prejaví | Layout z cache obišiel nové pravidlo | Kľúč cache obsahuje hash pravidiel | naživo |

## S5 — Viac používateľov na jednom serveri

| Kontrola | Výsledok | Druh |
|---|---|---|
| Dvaja volajúci s rôznym `X-EA-Model` súčasne si nezapisujú do modelu toho druhého | ✅ | unit, naživo (lokálne, Bun) |
| Token volajúceho, ktorý PCS odmietne, sa vráti ako 401, nenahradí sa servisným účtom | ✅ | unit |
| To isté na nasadení v Kubernetes | čaká | — |

## P1 — Od zadania k modelu cez asistenta

**Cieľ.** Asistent z písomného zadania vytvorí model podľa zvolenej metodiky. Človek iba schvaľuje
alebo zamieta zmeny, ktoré navrhne. Scenár, jeho kroky a pravidlo schvaľovania sú v
[TEST-SCENARIOS.md](TEST-SCENARIOS.md#3-scenario-p1-from-a-specification-to-a-model-through-the-assistant);
vstupom je [zadanie-rezervacie.md](zadanie-rezervacie.md), rezervačný systém zasadačiek.

**Behy.** 27 behov od 21. 10. do 5. 11. 2026: ArchiMate 3.1 (10), TOGAF s princípmi ArchiMate (7)
a model C4 (7) a tri bez metodiky v znalostnej báze (P2). Čo beh našiel, sa opravilo a ďalší beh
to overil. Tabuľka ukazuje posledný beh každej metódy na súčasnom serveri a znalostnej báze.
Počty sú prečítané späť z modelu po behu, nie prevzaté z toho, čo asistent hlásil.

| Metóda | Koniec | Kolá, minúty | Karty uplatnené / zlyhané / zamietnuté | Prvky | Väzby | Diagramy (prvky, čiary) |
|---|---|---|---|---|---|---|
| ArchiMate 3.1 | DONE v oboch fázach | 8, 38,4 | 129 / 0 / 0 | 40 | 65 | 3: motivácia (20, 11), vrstvový (14, 14), kooperácia aplikácií (16, 30) |
| TOGAF s princípmi ArchiMate | DONE v oboch fázach | 9, 13,2 | 68 / 1 / 0 | 27 | 34 | 1: aplikačná architektúra (26, 34) |
| Model C4 | DONE v oboch fázach | 17, 14,9 | 39 / 0 / 15 | 9 | 10 | 2: kontext systému (5, 4), kontajnery (8, 6) |

Zlyhaná karta TOGAF bol layout, ktorý dostal namiesto identifikátora diagramu názov modelu; tool
to teraz odmietne skôr, než sa karta ukáže. 15 zamietnutých kariet C4 použilo identifikátory,
ktoré asistent nečítal; pravidlo schvaľovania ich zamietlo a ďalšia odpoveď použila skutočné.

**Čo behy našli a čo sa zmenilo.**

| Nájdené v behu | Zmena | Kde |
|---|---|---|
| Prvky ArchiMate vytvorené ako UML boxy s textovým stereotypom | Typ profilu vytvorí skutočný prvok, väzbu alebo pohľad MDG | server |
| `ea_create_connector` poslal smer, ktorý PCS odmieta | Schéma ponúka iba smery, ktoré PCS deklaruje | server |
| Návrh s identifikátorom, ktorý si asistent vymyslel | Odmietne sa hneď, skôr než sa ukáže karta | asistent |
| To isté vytvorenie navrhnuté v jednej odpovedi dvakrát | Jedna odpoveď navrhne každú zmenu raz | asistent |
| 50 layoutov skúšaných v dvoch odpovediach | Jeden layout na diagram v odpovedi, posúdený cez `analyze_diagram` | znalostná báza |
| Usmernenie si vypýtal raz, len na prehľad, a krok kontajnerov vynechal | Usmernenie si pýta znova pri každom kroku | znalostná báza |
| Krok kontextu C4 ponúkal hranicu a asociácie | Ponúka iba osoby, systémy a závislosti | znalostná báza |
| Diagram C4 rozložený ako riadky ArchiMate | Pravidlo ArchiMate potrebuje na diagrame aj prvky ArchiMate | znalostná báza |
| Názov hranice prečnieval cez prvý kontajner | Rámec je taký široký, ako potrebuje jeho názov | znalostná báza, layout |
| Stereotyp a názov sa nezmestili do boxu | Zachovaný box sa zväčší, kým sa zmestia | layout |
| Viac čiar končilo na jednej strane boxu v jednom bode | Ich konce sa rozložia po strane | layout |
| Asistent zväčšoval rozstupy, aby posunul popis | Prompt hovorí, že rozstup posúva boxy, nie popisy | znalostná báza |

## P2 — So znalostnou bázou metodiky a bez nej

**Cieľ.** Vyjadriť výskumnú otázku projektu číslom: modeluje asistent podľa metodiky vďaka tomu,
že má znalostnú bázu metodiky, po ktorej sa dá krok po kroku pohybovať? Postup a hodnotenie sú v
[TEST-SCENARIOS.md](TEST-SCENARIOS.md#4-scenario-p2-the-same-task-with-and-without-the-methodology-knowledge-base).
Variant „bez“ ponechá v znalostnej báze platformu, layout a asistenta a odstráni iba metodiky,
takže asistent má v oboch variantoch rovnaké tooly aj prompty.

**Hodnotenie.** Oba varianty sa merajú pravidlami samotnej metodiky v `rules-seed/`: pri C4
mapovaním `C4-EA-001` a pravidlom kontajnerov `C4-L2-CONTAINER`, pri ArchiMate profilom ArchiMate3
(`ARCHIMATE-EA-001`). Pohľad sa počíta ako pohľad ArchiMate, keď je jeho typ profilu ArchiMate3.
EA takému pohľadu ponechá `Diagram_Type` „Logical“ a typ profilu zapíše do `StyleEx` diagramu.

| Metóda | Znalostná báza | Koniec | Kolá, minúty | Prvky podľa metódy | Väzby podľa metódy | Diagramy podľa pravidla |
|---|---|---|---|---|---|---|
| Model C4 | s | DONE | 17, 14,9 | **9 / 9** | **10 / 10** | **1 / 1** diagram kontajnerov |
| Model C4 | bez | DONE | 22, 24,6 | 0 / 22 | 0 / 26 | 0 / 1 |
| ArchiMate 3.1 | s | DONE | 8, 38,4 | **40 / 40** | **65 / 65** | **3 / 3** pohľady ArchiMate |
| ArchiMate 3.1 | bez | zastavený (bez odpovede do 15 min) | 7, 76,3 | 55 / 55 | 0 / 44 | 0 / 3 |

**Bez znalostnej bázy** beh C4 urobil z každého prvku Object s vlastným stereotypom («Person»,
«Container», «Database Container», «External System»), z každej väzby Association a diagram
kontajnerov bez hranice systému. Beh ArchiMate mal prvky správne, lebo profil ArchiMate3 je
v katalógu platformy a schémy toolov ho ponúkajú aj bez metodiky. Väzby (35 Dependency,
9 Association) ani pohľady (tri obyčajné diagramy Logical) však podľa profilu neurobil. Trval aj
dvakrát dlhšie a skončil na časovom limite.

**So znalostnou bázou** oba behy modelovali podľa metódy od začiatku do konca. V C4: osoby
a kontajnery podľa mapovania, iba Dependency a hranica okolo kontajnerov, osoby a externý systém
mimo nej. V ArchiMate: prvky, väzby (Serving, Realization, Access, Assignment, Association)
aj pohľady cez profil.

| Diagram kontajnerov C4 so znalostnou bázou | bez nej |
|---|---|
| ![Kontajnery C4 so znalostnou bázou](img/p2-c4-containers-with-kb.png) | ![Kontajnery C4 bez znalostnej bázy](img/p2-c4-containers-without-kb.png) |

| Vrstvový pohľad ArchiMate so znalostnou bázou | bez nej |
|---|---|
| ![Vrstvový pohľad ArchiMate so znalostnou bázou](img/p2-archimate-layered-with-kb.png) | ![Vrstvový pohľad ArchiMate bez znalostnej bázy](img/p2-archimate-layered-without-kb.png) |

Obrázky sú schematický náhľad samotného servera (`ea_db_render_diagram`) nakreslený z geometrie
v repozitári.

**Čo skóre nemeria.** Overuje, že väzba je väzba ArchiMate, nie že ju metamodel medzi týmito
dvoma typmi prvkov dovoľuje. Beh TOGAF má napríklad Realization z aplikačných komponentov na
dátové objekty, kde ArchiMate používa Access. Neposudzuje, či model pokrýva zadanie. A ide o jeden
beh na variant: ukazuje veľkosť efektu, nie jeho rozptyl.

---

## Jednotkové testy

`npm test`: **394 testov v 107 sadách** pre server a `uv run pytest` v `assistant/api`:
**73 testov** pre API asistenta. Všetky prechádzajú bez databázy, PCS aj LLM a CI ich spúšťa pri
každom pushi. Čo ktorá oblasť pokrýva, je v [TEST-SCENARIOS.md](TEST-SCENARIOS.md#1-unit-tests).

## Známe obmedzenia

- **ArchiMate tvary potrebujú DB toolset.** Cez samotné OSLC sa prvky kreslia ako UML boxy
  s popisom stereotypu (pozri S2).
- **Odvodzovanie vzťahov ArchiMate** (ArchiMate 3.1, príloha B) nie je v znalostnej báze; vzťahy
  sa riadia aspektmi, mimo nich sa použije Association.
- **Vodorovné dráhy** sa nezoraďujú podľa toku; zvislé áno.
- **Staré riadky `t_diagramlinks`** sa pri prepočítaní layoutu nemažú.
- **Väčšina typov prvkov nemá metodické usmernenie** v ukážkovej metodike; metodika ArchiMate pokrýva svoj katalóg.
- **`preserveElementSizes`** nevie rozlíšiť rozmery nastavené človekom od rozmerov zapísaných predošlým behom.
- **Väzby cez medziľahlú vrstvu** (Business → Technology ponad Application) sa kreslia rovno; kanál sa používa len v rámci riadku.
- **Husté pohľady** (30 väzieb na 16 prvkoch v pohľade kooperácie aplikácií z P1) majú stále
  čiary cez riadok boxov.
- **Konce čiar sa rozkladajú iba po hornej a dolnej strane.** Čiary, ktoré končia na ľavej alebo
  pravej strane boxu, končia stále v jednom bode.

## Plánované scenáre

| # | Scenár | Čo by meral |
|---|---|---|
| P2 | Opakovanie každého variantu a TOGAF bez znalostnej bázy | rozptyl efektu P2, nie iba jeho veľkosť |
| P3 | Upgrade na Pro Cloud Server 6.5 | zmeny OSLC API, regresie toolov (PCS 6.5 mení autentifikáciu a po upgrade nespustí existujúce HTTP porty) |
| P4 | S5 na nasadení v Kubernetes | izolácia pri skutočnej súbežnosti |
