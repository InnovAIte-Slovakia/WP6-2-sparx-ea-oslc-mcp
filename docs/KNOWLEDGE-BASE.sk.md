# Znalostná báza: metodiky a ako ich nahrať

ea-mcp drží všetko, čo *vie*, v grafe v Neo4j. Patrí sem, aké typy prvkov a väzieb tento Pro
Cloud Server prijme, ako sa rozkladajú diagramy, prompty asistenta aj metodiky modelovania. Kód
obsahuje iba mechanizmy. Agent sa cez `ea_rules_guidance` spýta na krok, na ktorom práve je.
Dostane cieľ kroku, jeho pravidlá, typy prvkov, väzieb a diagramov, ktoré smie použiť, a ďalší
krok. Celú metodiku naraz nedostane nikdy.

Graf sa stavia z JSON súborov v [`rules-seed/`](../rules-seed). Bez Neo4j server použije tieto
súbory pre platformu a layout, ale `ea_rules_guidance` potom nemá žiadnu metodiku.

## Čo je súčasťou repozitára

| Metodika | Kľúč | Kroky | Pravidlá | Zdroj | Licencia zdroja |
|---|---|---|---|---|---|
| ArchiMate 3.1 (pohľady na architektúru podniku) | `archimate_3_1` | 10 | 15 | ArchiMate 3.1 Specification, The Open Group (C197) | podmienky The Open Group; tu sa nešíri |
| TOGAF, Architecture Development Method | `togaf_10` | 11 | 15 | The TOGAF Standard, 10th Edition, The Open Group | podmienky The Open Group; tu sa nešíri |
| C4 model (kontext, kontajnery, komponenty, kód) | `c4_model` | 5 | 7 | c4model.com, Simon Brown | CC BY 4.0 |
| Príklad: minimálne modelovanie v UML | `example_minimal` | 1 | 1 | napísaný pre tento repozitár | ako tento repozitár |

Okrem metodík sa vždy nahrá aj:
- vetva **platformy**: čo PCS prijme, 2 pravidlá a katalóg typov;
- vetva **layoutu**: 9 pravidiel, teda profily, politika enginu a pravidlá kontajnerov;
- balík **asistenta**: 5 promptov a texty servera.

Žiadna metodika necituje svoj zdroj. Každá je vlastné spracovanie projektu: kroky, ktorými
modelár prechádza, na čo ktorý krok slúži a ako sa jeho pojmy vytvárajú v Enterprise Architect
cez tento server. Príkladom je pravidlo `C4-EA-001`: C4 *Person* je Actor so stereotypom
`Person` a *Container* je Component, pri databáze DataStore. Samotné pojmy nájdeš v originále:

- **C4 model**: <https://c4model.com>. Voľne na čítanie, obsah stránky je pod CC BY 4.0.
- **ArchiMate**: The Open Group zverejňuje špecifikáciu vo svojej knižnici
  (<https://www.opengroup.org/archimate-forum/archimate-overview>). Kópia vyžaduje bezplatnú
  registráciu a platia pre ňu podmienky The Open Group.
- **TOGAF**: štandard poskytuje The Open Group (<https://www.opengroup.org/togaf>), tiež po
  registrácii a podľa jej podmienok.

Metodiky sa dajú kombinovať. Keď sa spýtaš na fázu TOGAF „s princípmi ArchiMate“, dostaneš krok
TOGAF spolu s krokmi ArchiMate na tých istých vrstvách.

## Nahratie znalostnej bázy do Neo4j

Potrebuješ databázu Neo4j 5, lokálnu alebo zdieľanú. Každý uzol znalostnej bázy má označenie
začínajúce na `EaMcp` a nahrávanie sa dotkne iba týchto uzlov. Nič iné v databáze sa nezmení.

### Možnosť A: zo seed súborov (keď máš tento repozitár)

```bash
export EA_RULES_NEO4J_URI=bolt://localhost:7687
export EA_RULES_NEO4J_USER=neo4j
export EA_RULES_NEO4J_PASSWORD=...        # povinné: fallback na predvolené heslo Neo4j nie je

npm ci && npm run build                            # seed skript používa skompilovaný server (dist/)
node scripts/seed-kb.mjs --verify                  # platforma, layout, asistent a všetky metodiky
node scripts/seed-kb.mjs --only c4 --verify        # jedna metodika, k tomu platforma, layout a asistent
node scripts/seed-kb.mjs --no-methodology          # iba platforma, layout a asistent
```

`--verify` po nahratí prejde graf a vypíše workflow a kroky každej metodiky. `--no-methodology`
nepridá žiadnu metodiku. Skôr nahratú metodiku však nezmaže.

### Možnosť B: zo súboru Cypher (iba Neo4j, bez Node.js)

[`kb/ea-mcp-kb.cypher`](../kb/ea-mcp-kb.cypher) obsahuje tú istú znalostnú bázu ako jeden
skript: platformu, layout, asistenta, ArchiMate 3.1, TOGAF, C4 a príklad.

```bash
cypher-shell -a bolt://localhost:7687 -u neo4j -p '...' -f kb/ea-mcp-kb.cypher
```

Skript najprv zmaže uzly `EaMcp*` a potom ich vytvorí znova, takže opakované spustenie dá ten
istý graf. Spúšťa asi tisíc príkazov po jednom, takže počítaj s niekoľkými minútami. Kontrola v Neo4j Browseri alebo v `cypher-shell`:

```cypher
MATCH (m:EaMcpMethodology)-[:HAS_WORKFLOW]->(:EaMcpWorkflow)-[:HAS_STEP]->(s:EaMcpStep)
RETURN m.key AS methodology, count(s) AS steps ORDER BY methodology;
```

Potom nasmeruj server na databázu (`EA_RULES_NEO4J_URI`, `_USER`, `_PASSWORD`) a reštartuj ho.
`ea_rules_guidance` bez argumentu vráti mapu metodík.

## Pridanie vlastnej metodiky

1. Skopíruj [`rules-seed/methodology/example/`](../rules-seed/methodology/example) do
   `rules-seed/methodology/<tvoja>/` a premenuj `key`.
2. `methodology.json` opisuje workflow. Každý krok má `key`, `goal`, `aliases` (slová, ktorými
   sa naň používateľ pýta), pravidlá (`rules`), ktoré ho riadia, a typy prvkov (`elements`),
   väzieb (`connectors`) a diagramu (`produces`), ktoré smie použiť. Typy sa odkazujú kľúčom na
   vetvu platformy, takže krok ponúkne iba to, čo tento PCS vie vytvoriť. `next` reťazí kroky.
3. `rules.json` obsahuje pravidlá. Každé má `rule_code`, `priority` (`binding` alebo
   `recommended`) a voľné `rule_data`, ktoré agent číta. Píš ho tak, ako by si zadával prácu
   kolegovi: čo modelovať, ako a kedy je krok hotový.
4. Nahraj ju príkazom `node scripts/seed-kb.mjs --only <tvoja> --verify`.
5. `classification` vyplň pravdivo. `.gitignore` drží mimo gitu každý adresár metodiky okrem
   štyroch vyššie, lebo metodika býva duševným vlastníctvom organizácie.

Ak chceš znalostnú bázu odovzdať niekomu, kto má iba Neo4j, exportuj ju do súboru Cypher:

```bash
node scripts/export-kb-cypher.mjs > kb/ea-mcp-kb.cypher
```
