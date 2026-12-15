# Architektúra

> 🇬🇧 English version: [ARCHITECTURE.md](ARCHITECTURE.md)

Softvér má tri časti:

- **ea-mcp** je MCP server. AI agentovi umožňuje čítať a meniť model v Sparx Enterprise Architect cez
  Pro Cloud Server (PCS).
- **Znalostná báza** obsahuje metodiku modelovania, katalóg platformy, pravidlá rozloženia a prompty
  asistenta. Je uložená v Neo4j.
- **Asistent modelovania** je webová aplikácia. S človekom komunikuje v chate a s modelom pracuje cez
  ea-mcp. Bez schválenia človekom nič nezmení.

ea-mcp sa dá používať aj bez asistenta, z ľubovoľného MCP klienta (Claude Desktop, Claude Code, Cursor,
LibreChat). Asistent potrebuje ea-mcp.

## 1. Komponenty

```mermaid
flowchart LR
  user([Architekt])
  subgraph clients["Klienti"]
    ui["UI asistenta<br/>React, prehliadač"]
    api["API asistenta<br/>FastAPI, agent LangChain"]
    mcpc["Ľubovoľný MCP klient<br/>Claude Desktop, Claude Code, Cursor"]
  end
  llm["LLM<br/>cez LiteLLM alebo iný<br/>endpoint kompatibilný s OpenAI"]
  subgraph server["ea-mcp (Node.js, TypeScript)"]
    tr["Transport<br/>stdio alebo Streamable HTTP<br/>bearer token, izolácia požiadaviek"]
    tools["Nástroje v toolsetoch<br/>status, discovery, read,<br/>write, db, rules, raw"]
    oslc["OSLC klient<br/>ea-client, ea-oslc"]
    cat["Katalóg platformy<br/>a kontroly zápisu"]
    lay["Rozloženie<br/>ELK, dagre, riadky, sekvencia,<br/>hodnotenie"]
    ren["Vykreslenie diagramu<br/>SVG a PNG"]
    db["SQL klient<br/>db-client, db-writes,<br/>most pyodbc"]
    rules["Prístup k znalostnej báze<br/>návod, prompty, zdroje"]
  end
  pcs["Sparx EA<br/>Pro Cloud Server<br/>OSLC REST"]
  sql[("Repozitár EA<br/>SQL Server")]
  kb[("Neo4j<br/>znalostná báza")]

  user --> ui --> api
  user --> mcpc
  api <--> llm
  mcpc <--> llm
  api -- "MCP, čítacie nástroje<br/>a schválené zápisy" --> tr
  mcpc -- MCP --> tr
  tr --> tools
  tools --> oslc --> pcs --> sql
  tools --> cat
  tools --> lay
  tools --> ren
  lay --> db
  ren --> db
  tools --> db -- "voliteľne, toolset db" --> sql
  tools --> rules --> kb
  cat --> kb
```

| Časť | Technológia | Kde |
|---|---|---|
| ea-mcp | Node.js 20+, TypeScript, MCP SDK 1.27, zod, elkjs, neo4j-driver | [`src/`](../src) |
| SQL most | Python 3 s pyodbc, server ho spúšťa ako podproces | [`src/db_bridge.py`](../src/db_bridge.py) |
| Znalostná báza | Neo4j 5, zdrojové súbory v JSON alebo jeden Cypher skript | [`rules-seed/`](../rules-seed), [`kb/`](../kb) |
| API asistenta | Python 3.11+, FastAPI, LangChain a LangGraph, langchain-mcp-adapters | [`assistant/api/`](../assistant/api) |
| UI asistenta | React 19, Vite 8, v kontajneri ho servuje nginx | [`assistant/web/`](../assistant/web) |
| Nasadenie | Dockerfile, Docker Compose, manifesty Kubernetes | [`docker-compose.yml`](../docker-compose.yml), [`k8s/`](../k8s) |

## 2. Server ea-mcp

| Modul | Zodpovednosť | Súbory |
|---|---|---|
| Vstup a transport | Načíta konfiguráciu, spustí stdio alebo Streamable HTTP (`POST/GET/DELETE /mcp`), zaregistruje nástroje, prompty a zdroje | `index.ts`, `config.ts` |
| Prístup a izolácia | Voliteľný bearer token na `/mcp`, spoločný alebo pre každú aplikáciu vlastný (`EA_MCP_CLIENTS`). Hlavičky `X-EA-Model`, `X-EA-Token` a `X-EA-Isolated` dajú požiadavke vlastný model a token, takže volajúci na jednom serveri sa navzájom neovplyvnia. Relácie používateľov (`ea_login` → `X-EA-Session`) spustia požiadavku s právami prihláseného používateľa; `X-EA-Write-Scope` obmedzí zápis na vybrané podstromy balíkov | `http-auth.ts`, `request-context.ts` |
| Nástroje | 86 nástrojov v siedmich toolsetoch. 54 je zapnutých predvolene, ostatné vyberá `EA_TOOLSETS` a režim iba na čítanie | `tools.ts` |
| OSLC klient | Prihlásenie, token PCS, čítanie a vytváranie zdrojov, RDF/XML pre creation factories, kontrola URL (iba nakonfigurovaný PCS) | `ea-client.ts`, `ea-oslc.ts` |
| Katalóg platformy | Typy prvkov, väzieb, diagramov a profilov, ktoré PCS deklaruje. Číta sa z jeho OSLC shapes a drží v znalostnej báze. Zapisovacie nástroje prijmú iba tieto typy | `oslc-api.ts`, `platform-catalog.ts`, `platform-source.ts` |
| Kontroly zápisu | Kontroly, ktoré zápis spraví skôr, než ho uvidí PCS (typ existuje, názov nie je obsadený). `ea_check_write` ich spustí bez zápisu | `write-checks.ts` |
| Prístup cez SQL | To, čo OSLC nevie: geometria diagramu, štýly, korene modelu, pohľady profilov. Zapisuje iba do povolených tabuliek a iba parametrizovanými príkazmi | `db-client.ts`, `db-writes.ts`, `db_bridge.py` |
| Rozloženie | Druh diagramu rozpozná podľa prvkov a vyberie algoritmus: ELK pre vnorené rámce a dráhy, riadky pre vrstvy ArchiMate, sekvenčné rozloženie, ploché algoritmy pre ostatné. Hodnotenie meria prekryvy, vnorenie a kríženia | `layout/` |
| Vykreslenie diagramu | Schematický obrázok diagramu z geometrie v repozitári, aby agent aj používateľ videli, čo vzniklo | `render/` |
| Prístup k znalostnej báze | Návod po krokoch metodiky, pravidlá, MCP prompty a zdroje, texty servera. Neo4j, alternatívne JSON súbory alebo Mongo | `rules/`, `server-texts.ts` |

Ako prebieha zápis:

1. Agent sa spýta `ea_rules_guidance`, na ktorom kroku je, ktoré typy smie použiť a ktoré pravidlá platia.
2. Zapisovací nástroj overí argumenty voči svojej schéme a katalógu platformy. Nesprávny typ alebo
   obsadený názov odmietne aj s dôvodom.
3. OSLC klient pošle zdroj na PCS s tokenom PCS a PCS ho zapíše do repozitára.
4. Ak zmenu cez OSLC urobiť nejde (súradnice, štýly), urobí ju toolset db v SQL, v tabuľkách, ktoré na to
   používa EA.
5. `auto_layout_diagram` vypočíta polohy. `ea_db_render_diagram` výsledok vykreslí na kontrolu.

## 3. Znalostná báza

Znalostná báza je graf s jedným koreňom a tromi vetvami:

- **Platforma:** čo tento PCS prijme (typy a pravidlá k nim). Generuje sa z OSLC shapes PCS.
- **Rozloženie:** ako sa diagramy kreslia (profily, rozmery, rozstupy).
- **Metodiky:** postupy zložené z krokov. Každý krok má svoje pravidlá, povolené typy, typ diagramu a
  profil rozloženia.

Verejné metodiky sú ArchiMate 3.1, TOGAF 10 ADM (aplikovaný s ArchiMate), model C4 a krátky príklad.
Organizácia si pridá vlastnú ako priečinok, ktorý zostane mimo repozitára.

`ea_rules_guidance` vracia vždy jeden krok. Agent nikdy nečíta celú metodiku naraz, takže dostane len to,
čo potrebuje aktuálny krok. Podrobnosti, zdroje a nahranie: [KNOWLEDGE-BASE.sk.md](KNOWLEDGE-BASE.sk.md).

## 4. Asistent modelovania

| Modul | Zodpovednosť | Súbory |
|---|---|---|
| HTTP API | `/api/chat` (jedno kolo, streamované ako Server-Sent Events), `/api/actions` (vykoná jednu schválenú zmenu), `/api/prompts`, `/api/health` | `api/app/main.py` |
| Agent | Cyklus volaní nad vybranými čítacími nástrojmi ea-mcp a dvoma koncovými nástrojmi, `propose_change` a `ask_options` | `api/app/agent.py`, `api/app/chat.py` |
| Nástroje ea-mcp | Pre každé kolo načíta nástroje ea-mcp. Čítacie dostane agent, zapisovacie nie | `api/app/ea_tools.py` |
| Návrhy | Navrhnutú zmenu overí voči schéme zapisovacieho nástroja a `ea_check_write`, podpíše ju a zobrazí ako kartu | `api/app/proposals.py` |
| Prompty | Systémový a úlohové prompty prichádzajú zo znalostnej bázy ea-mcp ako MCP prompty. Náhradou je krátky vstavaný prompt | `api/app/prompts.py` |
| UI | Chat, obrázky diagramov, karty na schválenie, tlačidlá volieb. Konverzáciu drží prehliadač | `web/src/` |

API si medzi požiadavkami nič nepamätá. Prehliadač posiela pri každom kole nedávnu históriu, takže
služba sa škáluje pridaním replík.

## 5. Návrh zo zadania so schválením

```mermaid
sequenceDiagram
  actor A as Architekt
  participant UI as UI asistenta
  participant API as API asistenta
  participant LLM
  participant M as ea-mcp
  participant P as PCS a repozitár
  A->>UI: Zadanie a „Design from requirements“
  UI->>API: POST /api/chat (história, model, fokus)
  API->>M: prompts/get (systémový a úlohový prompt zo znalostnej bázy)
  loop kým odpoveď nie je hotová
    API->>LLM: správy a čítacie nástroje
    LLM-->>API: volanie nástroja
    API->>M: ea_rules_guidance, ea_list_*, ea_db_render_diagram ...
    M->>P: čítanie cez OSLC alebo SQL
    M-->>API: výsledok
  end
  LLM-->>API: propose_change(tool, arguments, summary)
  API->>M: ea_check_write
  API-->>UI: karta podpísaná HMAC
  A->>UI: Schváliť
  UI->>API: POST /api/actions (karta a podpis)
  API->>M: zapisovací nástroj
  M->>P: vytvorenie cez OSLC
  M-->>UI: výsledok s identifikátormi nových objektov
```

Odmietnutý návrh sa nikdy nestane kartou. Model dostane dôvod a návrh opraví. Na tomto opakovanom
promptovaní návrh stojí.

## 6. Bezpečnosť

- **Bez človeka sa nič nezapíše.** Agent asistenta nemá zapisovací nástroj. Môže iba navrhovať a
  schválená karta sa vykoná raz. Prompt injection ukrytá v obsahu modelu tak sama nič nezmení.
- **Podpísané návrhy.** Každá karta nesie HMAC svojho id, nástroja a argumentov. `/api/actions` vykoná
  iba to, čo bolo navrhnuté a zobrazené, a opakovanie odmietne s kódom 409.
- **Iba povolené zápisy.** Návrh musí menovať jeden z desiatich zapisovacích nástrojov a zodpovedať jeho
  vstupnej schéme. Toolset db zapisuje iba do vymenovaných tabuliek a s parametrami, nikdy nie s hodnotami
  vloženými do textu SQL.
- **Tajomstvá sa nedostanú do výstupu.** Heslá a tokeny sa nedostanú do výsledkov nástrojov, logov ani
  chýb. Heslo k SQL dostane most cez stdin, nie v príkazovom riadku.
- **Okraj siete.** Bearer token na `/mcp` (`EA_MCP_AUTH_TOKEN`). Docker Compose publikuje iba na
  `127.0.0.1`. URL, ktoré nesmerujú na nakonfigurovaný PCS, sú odmietnuté.
- **Izolácia každej požiadavky.** Súbežné konverzácie si nemôžu prepnúť model ani použiť cudzí token.
- **Vlastné práva používateľa.** S reláciami používateľov (`EA_REQUIRE_SESSION=true`) beží každé volanie do EA
  pod prihláseným používateľom, nikdy nie pod servisným účtom; aplikácia dostane len nepriehľadné ID relácie,
  nikdy token PCS ani heslo. Audit log zapíše aplikáciu, používateľa, nástroj a výsledok.
- **Rozsah zápisu.** `X-EA-Write-Scope` alebo `EA_WRITE_SCOPE` pustí zápis len do vybraných podstromov balíkov,
  napr. TO-BE model vedľa AS-IS modelu zákazníka; zápis, ktorého cieľ sa nedá určiť, sa odmietne.
- **Nedôveryhodné XML.** Odpoveď s deklaráciou DOCTYPE alebo ENTITY sa odmietne ešte pred spracovaním a
  odpoveď, ktorá sa nedá prečítať, je chyba, nie prázdny výsledok.

Spevnenie zdieľanej inštalácie: [DEPLOYMENT.md, časť 6](DEPLOYMENT.md#6-hardening-a-shared-installation).

## 7. Varianty nasadenia

| Variant | Použitie | Návod |
|---|---|---|
| stdio na pracovnej stanici | Jeden človek, lokálny MCP klient | [DEPLOYMENT.md §3](DEPLOYMENT.md#3-on-a-workstation) |
| Docker Compose | ea-mcp, Neo4j a asistent na jednom stroji | [DEPLOYMENT.md §4](DEPLOYMENT.md#4-with-docker-compose) |
| Kubernetes | Zdieľaný server pre tím, s úlohou na nahranie znalostnej bázy | [DEPLOYMENT.md §5](DEPLOYMENT.md#5-on-kubernetes) |

Každý variant potrebuje Sparx EA Pro Cloud Server so zapnutým OSLC a účet s právami na model.
Prístup k SQL Serveru treba iba pre toolset db (geometria, rozloženie, vykreslenie).

## 8. Testy

- **Server:** 455 jednotkových testov (`npm test`), s rozloženiami prevzatými zo skutočných diagramov.
- **API asistenta:** 73 testov (`pytest`), namiesto LLM so skriptovaným modelom.
- **CI:** obe sady bežia pri každom pushi ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)).
- **Živé scenáre a vyhodnotenia P1 a P2** bežia proti skutočnému PCS:
  [TEST-SCENARIOS.md](TEST-SCENARIOS.md), [EVALUATION.sk.md](EVALUATION.sk.md).
