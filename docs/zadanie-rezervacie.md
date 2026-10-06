# Rezervačný systém zasadačiek (Meeting room booking) — zadanie

Hypotetické zadanie na overenie generovania IS architektúry cez ea-mcp. Nie je odvodené
od žiadneho reálneho projektu.

## Zámer

Firma má 12 zasadačiek v troch budovách. Rezervácie sa dnes robia cez zdieľaný kalendár,
čo vedie k dvojitým rezerváciám a k tomu, že nikto nevie, či sa rezervovaná miestnosť
naozaj použila. Cieľom je systém, ktorý rezervácie eviduje, bráni konfliktom a meria
skutočné využitie miestností.

## Aktéri

| Aktér | Popis |
|---|---|
| **Zamestnanec** (Employee) | Rezervuje miestnosť pre seba a pozvaných. Vidí a ruší vlastné rezervácie. |
| **Správca priestorov** (Facility manager) | Spravuje zoznam miestností a ich vybavenie, rieši konflikty, vidí štatistiky využitia. |
| **Recepcia** (Reception) | Potvrdzuje príchod externých hostí a tým aj reálne použitie miestnosti. |
| **Kalendárový systém** (Calendar system) | Externý systém, do ktorého sa rezervácia premieta ako udalosť. Nie je používateľ. |

## Funkčné požiadavky

- **FR-01** Systém eviduje zasadačky: názov, budova, poschodie, kapacita, vybavenie.
- **FR-02** Systém umožní zamestnancovi vytvoriť rezerváciu na konkrétnu miestnosť a časový úsek.
- **FR-03** Systém odmietne rezerváciu, ktorá sa časovo prekrýva s existujúcou na tej istej miestnosti.
- **FR-04** Systém umožní zamestnancovi zrušiť vlastnú rezerváciu najneskôr do jej začiatku.
- **FR-05** Systém umožní vyhľadať voľnú miestnosť podľa času, kapacity a požadovaného vybavenia.
- **FR-06** Systém eviduje pozvaných účastníkov rezervácie vrátane externých hostí.
- **FR-07** Systém premietne každú potvrdenú rezerváciu do kalendárového systému ako udalosť.
- **FR-08** Systém zaznamená skutočný príchod — potvrdenie recepciou alebo zamestnancom na mieste.
- **FR-09** Systém označí rezerváciu ako nevyužitú, ak do 15 minút od začiatku nikto nepotvrdil príchod.
- **FR-10** Systém poskytne správcovi štatistiku využitia miestností za obdobie.
- **FR-11** Systém umožní správcovi vyradiť miestnosť z rezervovania (rekonštrukcia, porucha).

## Nefunkčné požiadavky

- **NFR-01** Webová aplikácia, trojvrstvová architektúra: klient, aplikačný server, RDBMS.
- **NFR-02** Údaje o externých hosťoch sa uchovávajú najviac 90 dní (GDPR).
- **NFR-03** Prevádzka v pracovných dňoch 6:00–20:00, plánovaná odstávka mimo tohto času.

## Doménové entity

Pomenované v požiadavkách, s ich vzťahmi:

- **Miestnost** — názov, budova, poschodie, kapacita, stav (dostupná / vyradená)
- **Vybavenie** — číselník: projektor, videokonferencia, tabuľa, telefón
- **Rezervacia** — od, do, účel, stav (potvrdená / zrušená / nevyužitá)
- **Ucastnik** — väzba rezervácie na osobu, príznak externý
- **Osoba** — meno, e-mail; zamestnanec má aj osobné číslo
- **PotvrdenieProchodu** — čas potvrdenia, kto potvrdil

Miestnosť má vybavenie (0..*). Rezervácia sa týka práve jednej miestnosti a má 0..* účastníkov.
Potvrdenie príchodu patrí práve jednej rezervácii.

## Scenár UC-01: Vytvorenie rezervácie

Základná cesta, číslovane po krokoch:

1. Zamestnanec zadá požadovaný čas, počet miest a vybavenie.
2. Systém vráti zoznam voľných miestností, ktoré podmienkam vyhovujú.
3. Zamestnanec vyberie miestnosť a doplní účel a pozvaných.
4. Systém overí, že v danom čase pre tú miestnosť neexistuje iná rezervácia.
5. Systém rezerváciu uloží a označí ako potvrdenú.
6. Systém odošle rezerváciu do kalendárového systému.
7. Kalendárový systém potvrdí vytvorenie udalosti.
8. Systém zobrazí zamestnancovi potvrdenie s identifikátorom rezervácie.

Alternatíva 4a: v danom čase už rezervácia existuje — systém rezerváciu neuloží
a vyzve zamestnanca na výber iného času alebo miestnosti.
