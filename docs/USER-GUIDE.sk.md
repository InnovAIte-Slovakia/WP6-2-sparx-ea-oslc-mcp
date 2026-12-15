# Používateľská príručka

> 🇬🇧 English version: [USER-GUIDE.md](USER-GUIDE.md)

S modelom sa dá pracovať dvoma spôsobmi:

- **Asistent modelovania** je webový chat. Opíšete, čo potrebujete, a asistent prečíta model, vysvetlí
  ho, posúdi diagramy a navrhne nové časti. Každá zmena, ktorú chce urobiť, je karta, ktorú schválite
  alebo zamietnete.
- **ea-mcp v MCP klientovi** dáva agentovi, napríklad Claude Desktop alebo Claude Code, priamy prístup
  k modelu. Agent môže čítať aj zapisovať, takže model chráni schvaľovanie volaní nástrojov v klientovi.

Oba spôsoby potrebujú inštaláciu, ktorá sa dostane na Sparx EA Pro Cloud Server, a nahratú znalostnú
bázu: [DEPLOYMENT.md](DEPLOYMENT.md). Snímky obrazovky nižšie sú z jedného sedenia nad testovacím modelom.
Úlohou bol kontextový diagram C4 pre vymyslený rezervačný systém zasadačiek zo zadania
[zadanie-rezervacie.md](zadanie-rezervacie.md). UI asistenta je v angličtine.

## 1. Asistent modelovania

### 1.1 Otvorenie a výber, na čom pracovať

Otvorte adresu asistenta (pri Docker Compose `http://localhost:8080`).

![Úvodná obrazovka asistenta](img/guide-01-start.png)

| Časť | Čo robí |
|---|---|
| **Model** | Model v PCS, s ktorým konverzácia pracuje. Prázdne pole znamená predvolený model servera, ktorý sa zobrazí ako nápoveda. Každý model má vlastnú konverzáciu |
| **Focus** | Na čom pracujete: balík `pk_{…}`, diagram `dg_{…}` alebo prvok `el_{…}`. Štítok ukáže, čo sa rozpoznalo. Používajú ho štartovacie úlohy |
| **Stav** (vpravo hore) | Zelený, keď ea-mcp odpovedá, spolu s použitým LLM. Červený aj s dôvodom, keď neodpovedá |
| **Štartovacie úlohy** | Úlohy zo znalostnej bázy: *Review this diagram* (potrebuje diagram vo Focus), *Design from requirements*, *What is in this model?* |

Môžete sa aj rovno spýtať, napríklad „Ktoré diagramy sú v tomto balíku?“.

### 1.2 Návrh zo zadania

Do poľa **Focus** dajte cieľový balík a kliknite na **Design from requirements**. Asistent vpíše úlohu
do textového poľa. Pod ňu vložte požiadavky a odošlite.

Asistent sa najprv opýta znalostnej bázy, ktorý krok metodiky platí (`ea_rules_guidance`). Potom
prečíta balík a odpovie plánom a kartou pre každú zmenu.

![Odpoveď s návrhom: plán a prvé karty](img/guide-02-design.png)

Štítky hore ukazujú, ktorými nástrojmi asistent čítal. Každá karta ukazuje:

- čo zmena robí a prečo, jednou vetou;
- nástroj ea-mcp, ktorý ju vykoná (`ea_create_element`);
- presné argumenty.

Asistent každý návrh skontroluje voči schéme nástroja a kontrolám zápisu servera ešte predtým, než
kartu zobrazí. Návrh, ktorý by zlyhal, sa mu vráti aj s dôvodom.

### 1.3 Schválenie alebo zamietnutie

**Approve and apply** vykoná túto jednu zmenu. **Dismiss** ju zahodí. Iná cesta do modelu nevedie.

![Vykonané karty](img/guide-03-applied.png)

Vykonaná karta to oznámi a pod **Details** si ponechá odpoveď servera. Odpoveď obsahuje identifikátor
toho, čo vzniklo. Povedzte asistentovi, nech pokračuje. Prečíta si výsledky vykonaných kariet a navrhne
ďalší krok: väzby, diagram, umiestnenie prvkov, rozloženie.

Zmenu schváľte, až keď existuje to, čo potrebuje. Prvky umiestnite na diagram až po jeho vytvorení a
diagram rozložte až potom, čo sú na ňom prvky. Ak karta odkazuje na niečo, čo ešte neexistuje, zamietnite
ju a povedzte to. Asistent ju navrhne znova so skutočným identifikátorom.

### 1.4 Posúdenie diagramu

Do poľa **Focus** dajte diagram a kliknite na **Review this diagram**. Asistent:

1. vykreslí diagram z repozitára (`ea_db_render_diagram`);
2. ohodnotí rozloženie: prekryvy, čiary cez prvky, pomer strán (`analyze_diagram`);
3. skontroluje diagram voči pravidlám metodiky;
4. ku každému zisteniu navrhne opravu.

![Posúdenie: obrázok, skontrolované pravidlá, zistenia a karta s opravou](img/guide-04-review.png)

### 1.5 Výber z možností

Keď je viac rozumných ciest, asistent ich ponúkne ako tlačidlá. Kliknutie odošle voľbu ako vašu ďalšiu
správu.

![Možnosti ako tlačidlá](img/guide-06-choices.png)

### 1.6 Výsledok v Enterprise Architect

Všetko, čo asistent vytvoril, je bežný obsah modelu. Vidno ho v Enterprise Architect aj vo WebEA ako
čokoľvek, čo vytvoril človek.

![Diagram, ktorý vytvoril asistent, otvorený v Enterprise Architect](img/guide-05-ea.png)

### 1.7 Dobré vedieť

- **Nová konverzácia** (guma vedľa tlačidla odoslania) vymaže konverzáciu pre aktuálny model.
- **Stop** ukončí odpoveď, ktorá trvá príliš dlho. Už zobrazené karty zostanú.
- Konverzáciu drží prehliadač a prežije obnovenie stránky. Obrázky diagramov ho neprežijú.
- Asistent nemôže zapisovať sám, ani keď obsah modelu obsahuje pokyny. Môže iba navrhovať.

## 2. ea-mcp v MCP klientovi

Server pridajte do konfigurácie klienta. Pre lokálny server cez stdio:

```json
{
  "mcpServers": {
    "enterprise-architect": {
      "command": "node",
      "args": ["/path/to/ea-mcp/dist/index.js"],
      "env": {
        "EA_PCS_BASE_URL": "https://pcs.example.com",
        "EA_PCS_MODEL": "DemoModel",
        "EA_PCS_USERNAME": "your-username",
        "EA_PCS_PASSWORD": "your-password",
        "EA_AUTO_LOGIN": "true"
      }
    }
  }
}
```

Zdieľaný server cez HTTP a premenné pre toolsety db a rules opisujú [README](../README.sk.md#mcp-konfigurácia)
a [DEPLOYMENT.md §7](DEPLOYMENT.md#7-connecting-a-client-over-http).
Keď zdieľaný server pracuje s vlastnými právami každého používateľa (`EA_REQUIRE_SESSION=true`), klient
vás prihlási vaším menom a heslom: buď zavolá `ea_login` a posiela reláciu, ktorú dostane, alebo pri
každom volaní pošle `X-EA-User` / `X-EA-Password`. Viď
[Relácie používateľov](../README.sk.md#relácie-používateľov-ea_require_session).

Potom sa pýtajte bežnou rečou, napríklad:

- „Skontroluj spojenie s Enterprise Architect.“ Agent zavolá `ea_status`.
- „Čo je v balíku Rezervácie?“ Zavolá `ea_list_packages`, `ea_list_elements` a `ea_list_diagrams`.
- „Navrhni aplikačnú vrstvu tohto zadania podľa ArchiMate v balíku pk_{…}.“ Prejde metodiku cez
  `ea_rules_guidance` a potom vytvorí prvky, väzby a rozložený pohľad.
- „Ukáž mi diagram dg_{…}.“ Vráti obrázok, ktorý nakreslí `ea_db_render_diagram`.

Tie isté úlohy, ktoré ponúka asistent, sú aj MCP prompty. Klient, ktorý vypisuje prompty, ich ukáže ako
*review_diagram*, *design_from_requirements* a *model_overview*.

So zapnutými zapisovacími nástrojmi agent mení model priamo. Nechajte v klientovi zapnuté schvaľovanie
každého volania alebo spustite server s `EA_READ_ONLY_MODE=true` a model si bezpečne prezrite.
